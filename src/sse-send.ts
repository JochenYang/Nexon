/**
 * Bounded, ordered send buffer for one SSE response.
 *
 * `res.write` returning false means the response's own buffer is full. Later frames are held here
 * in order until the response emits `drain`; the queue has a byte cap so a subscriber that stops
 * reading cannot grow memory without bound. Crossing the cap closes the sender and calls
 * `onOverflow` once so the caller can end the response: the client reconnects and re-reads state
 * instead of receiving a stream with a silently dropped frame.
 */
export const SSE_MAX_QUEUED_BYTES = 2 * 1024 * 1024;

export interface SseSink {
  /** Same contract as `ServerResponse.write`: false means the sink's buffer is full. */
  write(chunk: string): boolean;
}

export interface SseSenderOptions {
  /** Byte cap for frames queued while the response is blocked; defaults to SSE_MAX_QUEUED_BYTES. */
  maxQueuedBytes?: number;
  /** Called once when a frame would exceed the cap; the sender is already closed. */
  onOverflow?: () => void;
}

export class SseSender {
  private readonly maxQueuedBytes: number;
  private readonly onOverflow?: () => void;
  private readonly queue: string[] = [];
  private queuedBytes = 0;
  private blocked = false;
  private closed = false;

  constructor(private readonly sink: SseSink, options: SseSenderOptions = {}) {
    this.maxQueuedBytes = Math.max(1, options.maxQueuedBytes ?? SSE_MAX_QUEUED_BYTES);
    this.onOverflow = options.onOverflow;
  }

  get isBlocked(): boolean {
    return this.blocked;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get pendingBytes(): number {
    return this.queuedBytes;
  }

  get pendingCount(): number {
    return this.queue.length;
  }

  /** Write a frame now, or hold it in order while the response is blocked. */
  send(chunk: string): void {
    if (this.closed) return;
    if (!this.blocked) {
      if (this.write(chunk)) return;
      this.blocked = true;
      return;
    }
    const bytes = Buffer.byteLength(chunk, "utf8");
    if (this.queuedBytes + bytes > this.maxQueuedBytes) {
      this.overflow();
      return;
    }
    this.queue.push(chunk);
    this.queuedBytes += bytes;
  }

  /** The response emitted `drain`: write held frames in order until one blocks again. */
  drain(): void {
    if (this.closed || !this.blocked) return;
    while (this.queue.length > 0) {
      const chunk = this.queue.shift()!;
      this.queuedBytes -= Buffer.byteLength(chunk, "utf8");
      if (!this.write(chunk)) return;
    }
    this.blocked = false;
  }

  /** Stop sending: drop anything held and ignore later frames. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.blocked = false;
    this.queue.length = 0;
    this.queuedBytes = 0;
  }

  private write(chunk: string): boolean {
    try {
      return this.sink.write(chunk) !== false;
    } catch {
      // A destroyed response throws on write; close so no further frame reaches it.
      this.close();
      return true;
    }
  }

  private overflow(): void {
    if (this.closed) return;
    this.close();
    try {
      this.onOverflow?.();
    } catch {
      // Closing the response is the caller's best effort; never let it escape an event emit.
    }
  }
}
