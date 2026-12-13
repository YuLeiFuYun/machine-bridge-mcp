// Byte-size strategy for each hop. Keep a single bounded terminal envelope
// outside the queue and drain it in pieces, never a queue of full responses.
export const SSE_WINDOW_BYTES = 64 * 1024;
export const SSE_QUEUE = Object.freeze({
  highWaterMark: SSE_WINDOW_BYTES,
  size: (chunk: Uint8Array) => chunk.byteLength,
});

// A queued subarray would keep its entire backing buffer alive despite its
// byte-size charge. Only pass through a complete, already bounded allocation.
export function windowChunk(bytes: Uint8Array, available: number): Uint8Array {
  if (bytes.byteLength <= available && bytes.byteLength === bytes.buffer.byteLength) return bytes;
  return new Uint8Array(bytes.subarray(0, available));
}

const encoder = new TextEncoder();

export function eventStreamResponse(body: ReadableStream<Uint8Array>): Response {
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store, no-transform",
      "x-accel-buffering": "no",
      "x-content-type-options": "nosniff",
    },
  });
}

function frame(message: unknown) {
  return encoder.encode("event: message\ndata: " + JSON.stringify(message) + "\n\n");
}

type Target = ReadableStreamDefaultController<Uint8Array>;

export class SseFrames {
  private readonly target: Target;
  private readonly messages: unknown[];
  private pending?: Uint8Array;
  private latestProgress?: Uint8Array;
  private ending = false;
  private closed = false;

  constructor(target: Target, initial: readonly unknown[] = []) {
    this.target = target;
    // The caller must own the queue before enqueue can re-enter pull in workerd.
    this.messages = [...initial];
  }

  progress(event: unknown): void {
    if (this.ending || this.closed) return;
    const next = frame(event);
    if (next.byteLength > SSE_WINDOW_BYTES) return;
    this.latestProgress = next;
    this.drain();
  }

  finish(...terminal: unknown[]): void {
    if (this.ending || this.closed) return;
    this.ending = true;
    this.latestProgress = undefined;
    this.messages.push(...terminal);
    this.drain();
  }

  drain(): void {
    if (this.closed) return;
    while ((this.target.desiredSize ?? 0) > 0) {
      const available = this.target.desiredSize!;
      if (!this.pending && this.messages.length) this.pending = frame(this.messages.shift());
      if (!this.pending) {
        if (this.latestProgress && this.latestProgress.byteLength <= available) {
          const progress = this.latestProgress;
          this.latestProgress = undefined;
          this.target.enqueue(progress);
        }
        break;
      }
      const next = this.pending;
      this.pending = next.byteLength > available ? next.subarray(available) : undefined;
      this.target.enqueue(windowChunk(next, available));
    }
    if (this.ending && !this.pending && !this.messages.length) this.stop(true);
  }

  stop(close: boolean): void {
    if (this.closed) return;
    this.closed = true;
    this.messages.length = 0;
    this.pending = this.latestProgress = undefined;
    if (close) this.target.close();
  }
}
