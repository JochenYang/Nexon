/**
 * Reply repetition guard: watches the model's streamed reply for a loop and says when it must * stop. Text is cut into line + sentence units, the last 256 units are kept in a ring, and a
 * window with at most 16 distinct units is a loop. A cycle longer than that rule can see is
 * caught by repetition itself: the last units repeating one period three times in a row is a
 * loop, however many distinct units the cycle holds. Units with no letter, digit or emoji are
 * not counted (braces, table separators), and a long line with no newline is judged on its own:
 * the very same block three times is a loop, and so is prose that keeps saying the same few
 * words, while a long opaque token (base64, a hash, minified code) is left alone unless the same
 * block really does come round again.
 *
 * The byte and time ceilings are a last resort for output that never repeats at all (a counter
 * that keeps counting). They sit far above anything a real reply or a real tool call produces:
 * cutting a long answer or a large file body short would cost far more than the runaway they
 * bound.
 */

import crypto from "node:crypto";

export interface LoopVerdict {
  loop: boolean;
  /** Up to six of the repeated units, for the event the page draws. */
  sample: string[];
}

/** The error a provider throws after it stopped reading a looping stream. */
export class LoopDetectedError extends Error {
  readonly loop = true;
  readonly sample: string[];
  constructor(sample: string[], message = "the model started repeating itself in a loop; the reply was stopped") {
    super(message);
    this.name = "LoopDetectedError";
    this.sample = sample.slice(0, 6);
  }
}

const DEFAULT_WINDOW_SIZE = 256;
const DEFAULT_MAX_DISTINCT = 16;
const DEFAULT_MIN_UNITS = 32;
/** A line that reaches this length without a newline is judged as a long unit of its own. */
const DEFAULT_LONG_UNIT_CHARS = 200;
const LONG_UNIT_STREAK = 3;
const LONG_UNIT_MAX_WORDS = 8;
const MAX_SAMPLE = 6;
/** Hard caps that catch a runaway that never repeats; far above any real reply or tool call. */
const DEFAULT_MAX_BYTES = 1024 * 1024;
const DEFAULT_MAX_DURATION_MS = 600_000;
/** A tool call carries a file body, so its ceiling sits above the largest argument any tool takes. */
const DEFAULT_MAX_TOOL_BYTES = 16 * 1024 * 1024;
/** A cycle of at most this many distinct units is caught by repetition; three rounds in a row. */
const CYCLE_REPEATS = 3;
/** A long unbroken run counts as prose only when it actually has this many words. */
const LONG_UNIT_MIN_WORDS = 8;
/** Tool-call sequence rules: N identical calls in a row, or a short period cycling 8 rounds. */
const TOOL_SAME_CALL_STREAK = 8;
const TOOL_CALL_CYCLE_MAX_PERIOD = 4;
const TOOL_CALL_CYCLE_ROUNDS = 8;

export interface ReplyLoopGuardOptions {
  windowSize?: number;
  maxDistinct?: number;
  minUnits?: number;
  longUnitChars?: number;
  maxBytes?: number;
  maxDurationMs?: number;
  /** Off means nothing is watched and nothing is cut; the setting behind it is the person's. */
  enabled?: boolean;
  /**
   * Tool-argument mode: arguments are JSON, where `\n` is two characters rather than a line
   * break and periods sit inside paths and versions, and a legitimate file body can repeat the
   * same object or row many times. Natural-language or chunk-internal repetition rules mistake
   * such bodies for loops and miss identical calls at unlucky alignments, so this mode judges
   * only repetition across tool calls in one reply (split via `endCall()`) plus the byte/time
   * ceilings. Cross-turn identical tool calls are the stall guard's job.
   */
  toolArguments?: boolean;
}

export interface ReplyLoopGuards {
  content: ReplyLoopGuard;
  reasoning: ReplyLoopGuard;
  tools: ReplyLoopGuard;
}

/** One guard per streamed channel: reply text, reasoning text and tool-call arguments. */
export function createReplyLoopGuards(options: ReplyLoopGuardOptions = {}): ReplyLoopGuards {
  return {
    content: new ReplyLoopGuard(options),
    reasoning: new ReplyLoopGuard(options),
    // Writing a file streams its whole body as one tool argument, so this channel's byte ceiling
    // is the one that must never cut legitimate work short. Tool arguments are JSON: they are
    // judged by exact repetition, never by periods inside paths, versions and numbers.
    tools: new ReplyLoopGuard({
      ...options,
      maxBytes: options.maxBytes ?? DEFAULT_MAX_TOOL_BYTES,
      toolArguments: true,
    }),
  };
}

function hasSemanticContent(unit: string): boolean {
  const text = unit.trim();
  if (!text) return false;
  if (!/[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(text)) return false;
  // A table separator or a run of punctuation is not content, even when a stray digit appears.
  if (/^[\s|:+\-=_*]+$/u.test(text)) return false;
  return true;
}

/** The unit key: trailing punctuation removed, lower-cased, at most 256 characters. */
export function replyUnitKey(unit: string): string {
  return unit.trim()
    .replace(/[^\p{L}\p{N}\p{Extended_Pictographic}]+$/u, "")
    .toLowerCase()
    .slice(0, 256);
}

function wordsOf(unit: string): string[] {
  return unit.toLowerCase().match(/[\p{L}\p{N}_']+/gu) ?? [];
}

export class ReplyLoopGuard {
  private readonly windowSize: number;
  private readonly maxDistinct: number;
  private readonly minUnits: number;
  private readonly longUnitChars: number;
  private readonly maxBytes: number;
  private readonly maxDurationMs: number;
  private readonly enabled: boolean;
  private readonly toolArguments: boolean;
  private readonly startedAt = Date.now();
  private totalBytes = 0;
  private lastText = "";
  private buffer = "";
  /** Incremental scan cursor into `buffer` so boundary() never rescans what it already read. */
  private scanFrom = 0;
  private readonly callKeys: string[] = [];
  private readonly callShown = new Map<string, string>();
  private readonly ring: string[] = [];
  private readonly counts = new Map<string, number>();
  private readonly shown = new Map<string, string>();
  private readonly longUnits: string[] = [];
  private detected = false;
  private lastSample: string[] = [];

  constructor(options: ReplyLoopGuardOptions = {}) {
    this.windowSize = options.windowSize ?? DEFAULT_WINDOW_SIZE;
    this.maxDistinct = options.maxDistinct ?? DEFAULT_MAX_DISTINCT;
    this.minUnits = options.minUnits ?? DEFAULT_MIN_UNITS;
    this.longUnitChars = options.longUnitChars ?? DEFAULT_LONG_UNIT_CHARS;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.maxDurationMs = options.maxDurationMs ?? DEFAULT_MAX_DURATION_MS;
    this.enabled = options.enabled !== false;
    this.toolArguments = options.toolArguments === true;
  }

  get isLoop(): boolean {
    return this.detected;
  }

  /** Feed streamed text; returns `{ loop: true }` once the window looks like a loop. */
  push(text: string): LoopVerdict {
    if (!this.enabled) return { loop: false, sample: [] };
    if (this.detected) return { loop: true, sample: [...this.lastSample] };
    if (text) {
      this.buffer += text;
      this.totalBytes += Buffer.byteLength(text, "utf8");
      this.lastText = text.length > 240 ? text.slice(-240) : text;
    }
    if (this.toolArguments) {
      return this.hardBound() ?? { loop: false, sample: [] };
    }
    for (;;) {
      const cut = this.boundary(this.buffer);
      if (cut > 0) {
        const unit = this.buffer.slice(0, cut);
        this.buffer = this.buffer.slice(cut);
        this.scanFrom = 0;
        if (this.addUnit(unit)) return { loop: true, sample: [...this.lastSample] };
        continue;
      }
      if (this.buffer.length > this.longUnitChars) {
        const unit = this.buffer.slice(0, this.longUnitChars);
        this.buffer = this.buffer.slice(this.longUnitChars);
        this.scanFrom = Math.max(0, this.scanFrom - this.longUnitChars);
        if (this.addUnit(unit, true)) return { loop: true, sample: [...this.lastSample] };
        continue;
      }
      break;
    }
    return this.hardBound() ?? { loop: false, sample: [] };
  }

  /** Mark the end of one tool call's arguments in tool-argument mode. */
  endCall(): LoopVerdict {
    if (!this.enabled) return { loop: false, sample: [] };
    if (!this.detected && this.toolArguments) this.finishToolCallUnit();
    if (this.detected) return { loop: true, sample: [...this.lastSample] };
    return { loop: false, sample: [] };
  }

  /** Flush whatever text remains when the stream ends. */
  finish(): LoopVerdict {
    if (!this.enabled) return { loop: false, sample: [] };
    if (this.detected) return { loop: true, sample: [...this.lastSample] };
    if (this.toolArguments) {
      if (this.buffer.trim()) this.finishToolCallUnit();
      return this.hardBound() ?? { loop: false, sample: [] };
    }
    const rest = this.buffer;
    this.buffer = "";
    this.scanFrom = 0;
    if (rest.trim() && this.addUnit(rest)) return { loop: true, sample: [...this.lastSample] };
    return this.hardBound() ?? { loop: false, sample: [] };
  }

  /** The total-byte and elapsed-time ceiling, independent of how varied the output looks. */
  private hardBound(): LoopVerdict | null {
    if (this.totalBytes <= this.maxBytes && Date.now() - this.startedAt <= this.maxDurationMs) return null;
    const sample = this.sample();
    if (sample.length === 0 && this.lastText.trim()) sample.push(this.lastText.trim().slice(0, 120));
    this.trigger(sample);
    return { loop: true, sample: [...this.lastSample] };
  }

  private sample(): string[] {
    return [...this.counts.keys()].slice(0, MAX_SAMPLE).map((unitKey) => this.shown.get(unitKey) ?? unitKey);
  }

  /** Index just past the next unit boundary (newline or sentence end), or -1 when none. */
  private boundary(text: string): number {
    // Keep a trailing \r unscanned until the next chunk tells us whether \n follows it.
    const limit = text.endsWith("\r") ? text.length - 1 : text.length;
    for (let index = Math.min(this.scanFrom, limit); index < limit; index += 1) {
      const ch = text[index];
      if (ch === "\n") {
        this.scanFrom = 0;
        return index + 1;
      }
      if (ch === "\r") {
        this.scanFrom = 0;
        return index + 1;
      }
      if (ch === "." || ch === "!" || ch === "?" || ch === "。" || ch === "！" || ch === "？") {
        this.scanFrom = 0;
        return index + 1;
      }
    }
    this.scanFrom = limit;
    return -1;
  }

  /** Record one completed tool call's arguments and check cross-call repetition. */
  private finishToolCallUnit(): void {
    const text = this.buffer.trim();
    this.buffer = "";
    if (!text) return;
    const key = crypto.createHash("sha256").update(text).digest("hex");
    this.callKeys.push(key);
    if (!this.callShown.has(key)) this.callShown.set(key, text.slice(0, 120));
    if (this.callKeys.length > 64) this.callKeys.shift();
    this.checkToolCallCycle();
  }

  private checkToolCallCycle(): boolean {
    const n = this.callKeys.length;
    if (n === 0) return false;
    let streak = 1;
    for (let i = n - 1; i > 0 && this.callKeys[i] === this.callKeys[i - 1]; i -= 1) streak += 1;
    if (streak >= TOOL_SAME_CALL_STREAK) {
      this.trigger([this.callShown.get(this.callKeys[n - 1]) ?? ""]);
      return true;
    }
    const maxPeriod = Math.min(TOOL_CALL_CYCLE_MAX_PERIOD, Math.floor(n / TOOL_CALL_CYCLE_ROUNDS));
    for (let period = 2; period <= maxPeriod; period += 1) {
      const span = period * TOOL_CALL_CYCLE_ROUNDS;
      let same = true;
      for (let offset = 1; offset <= span - period && same; offset += 1) {
        if (this.callKeys[n - offset] !== this.callKeys[n - offset - period]) same = false;
      }
      if (same) {
        const samples: string[] = [];
        for (let i = 0; i < period && samples.length < MAX_SAMPLE; i += 1) {
          const sample = this.callShown.get(this.callKeys[n - 1 - i]);
          if (sample) samples.push(sample);
        }
        this.trigger(samples);
        return true;
      }
    }
    return false;
  }

  private addUnit(raw: string, overflow = false): boolean {
    const text = raw.trim();
    if (!text) return false;
    if (!hasSemanticContent(text)) return false;
    const key = replyUnitKey(text);
    if (!key) return false;
    const long = overflow || (!text.includes("\n") && text.length >= this.longUnitChars);
    if (long) {
      this.longUnits.push(text);
      if (this.longUnits.length > LONG_UNIT_STREAK) this.longUnits.shift();
      if (this.longUnits.length === LONG_UNIT_STREAK) {
        const keys = this.longUnits.map((unit) => replyUnitKey(unit));
        const words = this.longUnits.map((unit) => wordsOf(unit));
        // The very same block three times is a loop, and so is prose that keeps saying the same
        // few words. A long run with no whitespace is one opaque token — base64, a hash, minified
        // code — whose chunks say nothing about repetition: only the identical block counts there,
        // or writing a file with a base64 body in it would be cut as a loop.
        const sameBlock = keys.every((key) => key === keys[0]);
        const prose = words.every((list) => list.length >= LONG_UNIT_MIN_WORDS);
        const fewWords = prose && new Set(words.flat()).size <= LONG_UNIT_MAX_WORDS;
        if (sameBlock || fewWords) {
          return this.trigger(this.longUnits.map((unit) => unit.slice(0, 120)));
        }
      }
    } else {
      this.longUnits.length = 0;
    }
    this.ring.push(key);
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
    if (!this.shown.has(key)) this.shown.set(key, text.slice(0, 120));
    if (this.ring.length > this.windowSize) {
      const dropped = this.ring.shift() as string;
      const left = (this.counts.get(dropped) ?? 1) - 1;
      if (left <= 0) {
        this.counts.delete(dropped);
        this.shown.delete(dropped);
      } else {
        this.counts.set(dropped, left);
      }
    }
    if (this.ring.length >= this.minUnits && this.counts.size <= this.maxDistinct) {
      return this.trigger(this.sample());
    }
    if (this.repeatsCycle()) return this.trigger(this.sample());
    return false;
  }

  /**
   * Whether the units just seen repeat one period three times in a row. The distinct-count rule
   * cannot see a cycle that holds more distinct units than it allows — seventeen different lines
   * going round — yet the same cycle coming round again is exactly what a loop is.
   */
  private repeatsCycle(): boolean {
    const seen = this.ring.length;
    // A short run is not evidence of anything: the window has to be as full as the distinct-count
    // rule wants before a repeating cycle means a loop rather than a table or a block of code.
    if (seen < this.minUnits) return false;
    const maxPeriod = Math.max(2, Math.floor(this.windowSize / CYCLE_REPEATS));
    for (let period = 2; period <= maxPeriod; period += 1) {
      if (seen < period * CYCLE_REPEATS) break;
      // One unit over and over is a period of one, which the distinct-count rule already owns;
      // this rule is for a cycle that really alternates.
      const last = this.ring[seen - 1];
      let varies = false;
      for (let at = seen - period; at < seen && !varies; at += 1) {
        if (this.ring[at] !== last) varies = true;
      }
      if (!varies) continue;
      let same = true;
      // The last three rounds only: each unit is compared with the one a period earlier, twice
      // round. Earlier units belong to whatever came before the cycle started.
      for (let offset = 1; offset <= period * (CYCLE_REPEATS - 1) && same; offset += 1) {
        if (this.ring[seen - offset] !== this.ring[seen - offset - period]) same = false;
      }
      if (same) return true;
    }
    return false;
  }

  private trigger(sample: string[]): boolean {
    this.detected = true;
    this.lastSample = sample.slice(0, MAX_SAMPLE);
    return true;
  }
}
