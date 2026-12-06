import { randomUUID } from 'node:crypto';
import { serialize, deserialize } from 'node:v8';
import type { Readable, Writable } from 'node:stream';

type Frame = { id: string; method: string; value?: unknown } | { reply: string; value?: unknown; error?: { message: string; code?: string; requestDispatched?: boolean } };
export type RpcHandler = (value: any) => unknown | Promise<unknown>;

/** A private pipe, never a network listener. No filesystem or shell RPCs exist. */
export class SandboxRpc {
  private buffer = '';
  private readonly pending = new Map<string, { resolve(value: any): void; reject(error: Error): void }>();
  private readonly handlers = new Map<string, RpcHandler>();
  private failure?: Error;
  constructor(input: Readable, private readonly output: Writable, options: { closeOnEnd?: boolean } = {}) {
    input.setEncoding('utf8');
    input.on('data', chunk => {
      this.buffer += chunk;
      if (Buffer.byteLength(this.buffer) > 64 * 1024 * 1024) return this.close(new Error('Sandbox protocol frame is too large.'));
      let end: number;
      while ((end = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, end); this.buffer = this.buffer.slice(end + 1);
        try { void this.receive(JSON.parse(line)).catch(error => this.close(error)); }
        catch { this.close(new Error('Invalid sandbox protocol response.')); }
      }
    });
    input.on('error', error => this.close(error));
    if (options.closeOnEnd !== false) input.on('end', () => this.close(new Error('Sandbox connection closed.')));
    output.on('error', error => this.close(error));
  }
  handle(method: string, handler: RpcHandler): () => void {
    if (this.handlers.has(method)) throw new Error(`Duplicate sandbox handler: ${method}`);
    this.handlers.set(method, handler);
    return () => this.handlers.delete(method);
  }
  request<T = any>(method: string, value?: unknown, timeoutMs?: number): Promise<T> {
    if (this.failure) return Promise.reject(this.failure);
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
        this.pending.delete(id); reject(new Error(`Sandbox request timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
      this.send({ id, method, value });
    });
  }
  close(error = new Error('Sandbox connection closed.')): void {
    if (this.failure) return;
    this.failure = error;
    for (const entry of this.pending.values()) entry.reject(error);
    this.pending.clear();
  }
  private send(frame: Frame): void {
    if (this.failure) return;
    try { this.output.write(JSON.stringify({ ...frame, value: Buffer.from(serialize(frame.value)).toString('base64') }) + '\n'); }
    catch (error) { this.close(error instanceof Error ? error : new Error(String(error))); }
  }
  private async receive(frame: Frame): Promise<void> {
    if (!frame || typeof frame !== 'object') return this.close(new Error('Invalid sandbox frame.'));
    if ('value' in frame) frame.value = deserialize(Buffer.from(frame.value as string, 'base64'));
    if ('reply' in frame) {
      const pending = this.pending.get(frame.reply);
      if (!pending) return;
      this.pending.delete(frame.reply);
      if (frame.error) pending.reject(Object.assign(new Error(frame.error.message), frame.error));
      else pending.resolve(frame.value);
      return;
    }
    if (typeof frame.id !== 'string' || typeof frame.method !== 'string') return this.close(new Error('Invalid sandbox request.'));
    try {
      const handler = this.handlers.get(frame.method);
      if (!handler) throw new Error(`Unsupported sandbox request: ${frame.method}`);
      this.send({ reply: frame.id, value: await handler(frame.value) });
    } catch (error) {
      const caught = error as Error & { code?: string; requestDispatched?: boolean };
      this.send({ reply: frame.id, error: { message: caught.message ?? String(error), code: caught.code, requestDispatched: caught.requestDispatched } });
    }
  }
}
