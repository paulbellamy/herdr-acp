// Newline-delimited JSON-RPC 2.0 over a pair of byte streams: the ACP stdio transport.
// Both sides can issue requests, so this is a symmetric peer rather than a server.

import type {Readable, Writable} from 'node:stream';

export type Json = null | boolean | number | string | Json[] | {[k: string]: Json};
type Id = number | string;
type Message = {jsonrpc?: '2.0'; id?: Id | null; method?: string; params?: unknown; result?: unknown; error?: {code: number; message: string; data?: unknown}};

export const ErrorCodes = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  resourceNotFound: -32002,
} as const;

export class RpcError extends Error {
  code: number;
  data?: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

type RequestHandler = (params: any) => unknown | Promise<unknown>;
type NotificationHandler = (params: any) => void | Promise<void>;

export class Peer {
  private requests = new Map<string, RequestHandler>();
  private notifications = new Map<string, NotificationHandler>();
  private pending = new Map<Id, {resolve: (v: any) => void; reject: (e: unknown) => void}>();
  private nextId = 0;
  private output: Writable;
  closed: Promise<void>;

  constructor(input: Readable, output: Writable) {
    this.output = output;
    this.closed = new Promise(resolve => {
      let buf = '';
      input.setEncoding('utf8');
      input.on('data', (chunk: string) => {
        buf += chunk;
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) this.receive(line);
        }
      });
      input.on('end', () => {
        for (const p of this.pending.values()) p.reject(new RpcError(ErrorCodes.internalError, 'connection closed'));
        this.pending.clear();
        resolve();
      });
    });
  }

  onRequest(method: string, handler: RequestHandler) { this.requests.set(method, handler); return this; }
  onNotification(method: string, handler: NotificationHandler) { this.notifications.set(method, handler); return this; }

  request<T = any>(method: string, params: unknown): Promise<T> { return this.start<T>(method, params).result; }

  // Like request(), but exposes the id so the caller can withdraw it with $/cancel_request.
  start<T = any>(method: string, params: unknown): {id: Id; result: Promise<T>; cancel: () => void} {
    const id = this.nextId++;
    const result = new Promise<T>((resolve, reject) => {
      this.pending.set(id, {resolve, reject});
      this.send({jsonrpc: '2.0', id, method, params});
    });
    return {id, result, cancel: () => this.notify('$/cancel_request', {requestId: id})};
  }

  notify(method: string, params: unknown) { this.send({jsonrpc: '2.0', method, params}); }

  private send(msg: Message) { this.output.write(JSON.stringify(msg) + '\n'); }

  private receive(line: string) {
    let msg: Message;
    try { msg = JSON.parse(line); } catch {
      return this.send({jsonrpc: '2.0', id: null, error: {code: ErrorCodes.parseError, message: 'parse error'}});
    }
    if (msg.method !== undefined) {
      if (msg.id !== undefined && msg.id !== null) void this.dispatchRequest(msg.id, msg.method, msg.params);
      else void this.dispatchNotification(msg.method, msg.params);
      return;
    }
    if (msg.id === undefined || msg.id === null) return;
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    if (msg.error) p.reject(new RpcError(msg.error.code, msg.error.message, msg.error.data));
    else p.resolve(msg.result);
  }

  private async dispatchRequest(id: Id, method: string, params: unknown) {
    const handler = this.requests.get(method);
    if (!handler) return this.send({jsonrpc: '2.0', id, error: {code: ErrorCodes.methodNotFound, message: `method not found: ${method}`}});
    try {
      const result = await handler(params ?? {});
      this.send({jsonrpc: '2.0', id, result: result ?? null});
    } catch (e) {
      const err = e instanceof RpcError ? e : new RpcError(ErrorCodes.internalError, e instanceof Error ? e.message : String(e));
      this.send({jsonrpc: '2.0', id, error: {code: err.code, message: err.message, ...(err.data === undefined ? {} : {data: err.data})}});
    }
  }

  private async dispatchNotification(method: string, params: unknown) {
    const handler = this.notifications.get(method);
    if (!handler) return; // unknown notifications are ignored, per JSON-RPC
    try { await handler(params ?? {}); } catch (e) { process.stderr.write(`herdr-acp: notification ${method} failed: ${e}\n`); }
  }
}
