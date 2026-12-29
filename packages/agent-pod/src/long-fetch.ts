/**
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Chris Knuteson
 */

/**
 * A `fetch`-compatible HTTP/HTTPS helper built on `node:http` / `node:https`
 * for long-running tool-gateway hops.
 *
 * Node 22's built-in `globalThis.fetch` (undici) enforces hardcoded 300 s
 * `headersTimeout` and `bodyTimeout` limits that kill legitimate long-running
 * `fleet.run_tool` and `code_interpreter` executions even when the caller's
 * `AbortSignal` / `timeoutMs` allows more time. Using `node:http(s)` avoids
 * undici's 300 s cliff while strictly honoring the caller's `AbortSignal` and
 * optional `timeoutMs`.
 */

import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';

export interface LongHttpFetchOptions {
  /** Optional default per-request wall-clock timeout in ms. Omit for no cap beyond `init.signal`. */
  readonly timeoutMs?: number;
}

export function createLongHttpFetch(opts: LongHttpFetchOptions = {}): typeof fetch {
  return (input, init) =>
    new Promise<Response>((resolve, reject) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        reject(new TypeError(`unsupported protocol: ${url.protocol}`));
        return;
      }
      const requestInit = init ?? {};
      const headersObj = Object.fromEntries(new Headers(requestInit.headers).entries());
      const bodyPayload = encodeBody(requestInit.body);
      if (bodyPayload !== undefined && !('content-length' in headersObj)) {
        headersObj['content-length'] = String(bodyPayload.byteLength);
      }

      const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
      const req = send(url, {
        method: requestInit.method ?? 'GET',
        headers: headersObj,
        timeout: 0,
      });
      req.setTimeout(0);

      let res: IncomingMessage | undefined;
      let timer: NodeJS.Timeout | undefined;
      let settled = false;

      const signal = requestInit.signal;
      let onAbort: (() => void) | undefined;

      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort);
          onAbort = undefined;
        }
      };

      const fail = (err: Error): void => {
        cleanup();
        req.destroy(err);
        res?.destroy(err);
        if (!settled) {
          settled = true;
          reject(err);
        }
      };

      if (opts.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0) {
        timer = setTimeout(() => {
          fail(
            new DOMException(
              `Request timed out after ${String(opts.timeoutMs)} ms`,
              'TimeoutError',
            ),
          );
        }, opts.timeoutMs);
        timer.unref();
      }

      if (signal) {
        onAbort = (): void => {
          const reason: unknown = signal.reason;
          fail(reason instanceof Error ? reason : new DOMException('Aborted', 'AbortError'));
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      req.on('error', fail);
      req.on('response', (r) => {
        res = r;
        r.once('end', cleanup);
        r.once('close', cleanup);
        r.once('error', cleanup);
        const headers = new Headers();
        for (const [k, v] of Object.entries(r.headers)) {
          if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
        }
        const status = r.statusCode ?? 502;
        const body =
          status === 204 || status === 304 ? null : (Readable.toWeb(r) as ReadableStream);
        settled = true;
        resolve(new Response(body, { status, statusText: r.statusMessage ?? '', headers }));
      });

      if (bodyPayload !== undefined) {
        req.end(bodyPayload);
      } else {
        req.end();
      }
    });
}

function encodeBody(body: RequestInit['body']): Buffer | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  throw new TypeError('long-fetch supports string, Uint8Array, or ArrayBuffer bodies only');
}
