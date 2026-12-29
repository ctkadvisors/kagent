/**
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Chris Knuteson
 */

import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

import { createLongHttpFetch } from './long-fetch.js';
import { ToolGatewayProvider } from './tool-gateway-provider.js';

let server: Server | undefined;

function serve(handler: (res: ServerResponse, body: string) => void): Promise<string> {
  return new Promise((resolve) => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        handler(res, Buffer.concat(chunks).toString('utf8'));
      });
    });
    server.requestTimeout = 0;
    server.headersTimeout = 0;
    server.listen(0, '127.0.0.1', () => {
      resolve(`http://127.0.0.1:${String((server?.address() as AddressInfo).port)}`);
    });
  });
}

afterEach(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    server = undefined;
  }
});

describe('createLongHttpFetch (agent-pod tool-gateway hop)', () => {
  it('completes delayed responses over node:http and returns a standard Response', async () => {
    const baseUrl = await serve((res, body) => {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ echoed: JSON.parse(body) as unknown }));
      }, 150);
    });
    const fetchImpl = createLongHttpFetch({ timeoutMs: 600_000 });
    const response = await fetchImpl(`${baseUrl}/v1/tool-runtime/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hello: 'world' }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ echoed: { hello: 'world' } });
  });

  it('honors caller AbortSignal and configured timeoutMs without hanging', async () => {
    const baseUrl = await serve(() => undefined);

    const ac = new AbortController();
    const aborted = createLongHttpFetch()(`${baseUrl}/v1/tool-runtime/invoke`, {
      method: 'POST',
      body: '{}',
      signal: ac.signal,
    });
    ac.abort();
    await expect(aborted).rejects.toMatchObject({ name: 'AbortError' });

    const timedOut = createLongHttpFetch({ timeoutMs: 50 })(`${baseUrl}/v1/tool-runtime/invoke`, {
      method: 'POST',
      body: '{}',
    });
    await expect(timedOut).rejects.toMatchObject({ name: 'TimeoutError' });
  });

  it('is used by ToolGatewayProvider by default instead of bare undici globalThis.fetch', async () => {
    const baseUrl = await serve((res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ content: 'ok-via-node-http', isError: false }));
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = () => {
      throw new Error('ToolGatewayProvider must not call bare globalThis.fetch');
    };
    try {
      const provider = new ToolGatewayProvider({
        baseUrl,
        task: { tenant: 't', namespace: 'ns', taskUid: 'uid', agentName: 'agent' },
        tools: ['code_interpreter.execute_code'],
      });
      const result = await provider.executeTool(
        {
          id: 'c1',
          name: 'code_interpreter.execute_code',
          args: { language: 'python', code: '1' },
        },
        { runId: 'run-1', abortSignal: new AbortController().signal },
      );
      expect(result.isError).toBe(false);
      expect(result.content).toBe('ok-via-node-http');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
