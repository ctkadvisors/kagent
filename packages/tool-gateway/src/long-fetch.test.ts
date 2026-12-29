/**
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Chris Knuteson
 */

import { mkdtempSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { LocalCodeRunner } from './code-runner.js';
import { createLongHttpFetch } from './long-fetch.js';
import { createPodCodeRunnerFactory, sandboxJob, type SandboxKube } from './pod-code-runner.js';
import { createSandboxHandler, createSandboxServer } from './sandbox-worker.js';
import { parseToolGatewayServerConfig, startToolGatewayServer } from './server.js';

const openServers: Server[] = [];

function trackServer(s: Server): Server {
  openServers.push(s);
  return s;
}

afterEach(async () => {
  while (openServers.length > 0) {
    const s = openServers.pop()!;
    if (s.listening) {
      s.closeAllConnections();
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  }
});

describe('long-timeout HTTP server & client configuration (no 300s undici/Node cliff)', () => {
  it('configures tool-gateway and sandbox-worker HTTP servers with requestTimeout=0 and headersTimeout=0', async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'gw-timeout-'));
    const gwServer = trackServer(
      await startToolGatewayServer({
        ...parseToolGatewayServerConfig({ KAGENT_TOOL_RUNTIME_WORKSPACE_ROOT: workspaceRoot }),
        port: 0,
      }),
    );
    expect(gwServer.requestTimeout).toBe(0);
    expect(gwServer.headersTimeout).toBe(0);

    const runner = new LocalCodeRunner({
      workspaceDir: mkdtempSync(join(tmpdir(), 'sbx-timeout-')),
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: '/tmp' },
    });
    const sbxServer = trackServer(
      createSandboxServer(createSandboxHandler(runner, 't'.repeat(64))),
    );
    expect(sbxServer.requestTimeout).toBe(0);
    expect(sbxServer.headersTimeout).toBe(0);
  });

  it('uses node:http long-fetch by default in createPodCodeRunnerFactory instead of bare globalThis.fetch', async () => {
    const token = 'a'.repeat(64);
    const runner = new LocalCodeRunner({
      workspaceDir: mkdtempSync(join(tmpdir(), 'sbx-hop-')),
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: '/tmp' },
    });
    const sbxServer = trackServer(createSandboxServer(createSandboxHandler(runner, token)));
    await new Promise<void>((resolve) => sbxServer.listen(0, '127.0.0.1', resolve));
    const port = (sbxServer.address() as AddressInfo).port;

    // Proxy 127.0.0.1:<port> via createLongHttpFetch directly and verify pod-code-runner
    // does not call bare globalThis.fetch.
    const originalFetch = globalThis.fetch;
    globalThis.fetch = () => {
      throw new Error('pod-code-runner must not call bare globalThis.fetch');
    };
    try {
      const longFetch = createLongHttpFetch();
      const res = await longFetch(`http://127.0.0.1:${String(port)}/v1/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ op: 'listFiles', arg: undefined }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, result: [] });

      // Also verify createPodCodeRunnerFactory without an explicit `fetch` option avoids globalThis.fetch.
      const jobs: Array<Record<string, unknown>> = [];
      const kube: SandboxKube = {
        createJob: (_ns, job) => {
          (job.metadata as Record<string, unknown>).uid = 'job-1';
          jobs.push(job);
          return Promise.resolve();
        },
        listTaskJobs: () => Promise.resolve(jobs as never),
        deleteJob: () => Promise.resolve(),
        runningPodIp: () => Promise.resolve('127.0.0.1'),
      };
      // Point sandboxJob defaults check too: idleSeconds=7200, workspace=8Gi, tmp=4Gi
      const spec = sandboxJob(
        { kube, namespace: 'kagent-system', image: 'gw:1' },
        { tenant: 't', namespace: 'kagent-system', taskUid: 'uid-1', agentName: 'agent' },
        'kagent-sbx-1',
        token,
      );
      const podSpec = (spec.spec as { template: { spec: Record<string, unknown> } }).template.spec;
      const env = (podSpec.containers as Array<{ env: Array<{ name: string; value: string }> }>)[0]!
        .env;
      expect(env.find((e) => e.name === 'KAGENT_SANDBOX_IDLE_SECONDS')?.value).toBe('7200');
      expect(podSpec.volumes).toEqual([
        { name: 'workspace', emptyDir: { sizeLimit: '8Gi' } },
        { name: 'tmp', emptyDir: { sizeLimit: '4Gi' } },
      ]);

      // Calling createPodCodeRunnerFactory with unreachable port fails via node:http (ECONNREFUSED),
      // NOT via our poisoned globalThis.fetch.
      const factory = createPodCodeRunnerFactory({
        kube,
        namespace: 'kagent-system',
        image: 'gw:1',
        readyTimeoutMs: 50,
        sleep: () => Promise.resolve(),
      });
      await expect(
        factory({
          tenant: 't',
          namespace: 'kagent-system',
          taskUid: 'uid-1',
          agentName: 'agent',
        }).listFiles(),
      ).rejects.toThrow(/code_sandbox_unavailable/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('honors AbortSignal and timeoutMs on createLongHttpFetch', async () => {
    const slowServer = trackServer(
      createServer((_req, _res: ServerResponse) => {
        // intentionally keep connection open
      }),
    );
    await new Promise<void>((resolve) => slowServer.listen(0, '127.0.0.1', resolve));
    const port = (slowServer.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${String(port)}/v1/run`;

    const ac = new AbortController();
    const abortPromise = createLongHttpFetch()(url, {
      method: 'POST',
      body: '{}',
      signal: ac.signal,
    });
    ac.abort();
    await expect(abortPromise).rejects.toMatchObject({ name: 'AbortError' });

    await expect(
      createLongHttpFetch({ timeoutMs: 50 })(url, { method: 'POST', body: '{}' }),
    ).rejects.toMatchObject({ name: 'TimeoutError' });
  });
});
