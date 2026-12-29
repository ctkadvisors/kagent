/**
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Chris Knuteson
 */

/**
 * Node http server. Routes:
 *
 *   POST /v1/chat/completions   — auth → router.route → JSON
 *   GET  /v1/models             — read-only list off the ModelIndex
 *   GET  /admin/capacity        — admin auth → AIMD + in-flight snapshot
 *   GET  /admin/usage[?...]     — admin auth → usage_records query
 *   GET  /healthz               — always 200 (process is up)
 *   GET  /readyz                — 200 only when runtime deps are ready
 *
 * Style mirrors `packages/operator/src/template-server.ts`: no
 * Express, just `createServer` + a request handler. Body-parse cap
 * is the same 64 KB bound (kagent prompts are large but bounded;
 * anything bigger looks like abuse). SSE streaming is structured to
 * land here in v0.2 — non-streaming responses are the v1 wire.
 */

import { DEFAULT_BACKEND_TIMEOUT_MS, DEFAULT_MAX_BODY_BYTES } from './env.js';
import { openSse } from './sse-reply.js';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import {
  adminAuth,
  buildCapacityResponse,
  buildUsageResponse,
  handleCreateApiKey,
  handleListApiKeys,
  handleRevokeApiKey,
  parseProviderDispatchControlBody,
  parseCreateApiKeyBody,
  parseRevokeIdFromUrl,
  providerDispatchControlResponse,
  validateRevokeId,
  type ProviderDispatchControl,
} from './admin-routes.js';
import { authenticate, type ApiKeyLookup } from './auth.js';
import { parseKagentHeaders } from './headers.js';
import type { AimdController } from './aimd.js';
import type { InFlightCounter } from './inflight-counter.js';
import type { ModelIndex } from './model-index.js';
import type { ApiKeyRepo } from './db/api-keys.js';
import type { UsageRepo } from './db/usage.js';
import { route, queuedRequestCount, type RouterDeps } from './router.js';
import { createOpenAIError, type ChatCompletionRequest, type ModelListResponse } from './types.js';

// 64 MiB default (configurable via KAGENT_LLM_GATEWAY_MAX_BODY_BYTES). Raised from
// 8 MiB so 512k–1M context requests never hit HTTP 413. Oversized bodies still get
// a clean 413 without destroying the socket mid-upload.
const MAX_BODY_BYTES = DEFAULT_MAX_BODY_BYTES;

class BodyTooLargeError extends Error {
  constructor(limitBytes: number) {
    super(`request body exceeds ${String(limitBytes)} bytes`);
  }
}

/**
 * Audit-rev2 M7 follow-up — gateway-side mTLS identity resolver.
 *
 * The agent-pod's `probeGatewayMtls` treats
 * `X-Kagent-Identity-Verified` absence as "UNVERIFIED" and presence as
 * the SPIFFE ID the gateway resolved during the mTLS handshake. The
 * gateway-side emission was the open question in
 * docs/GATEWAY-CONTRACT.md §4.3; this resolver closes the loop.
 *
 * Contract:
 *   - The resolver inspects the IncomingMessage's transport. When the
 *     socket is a TLSSocket AND a peer cert was actually verified
 *     (`socket.authorized === true` AND a SPIFFE URI SAN is present),
 *     it returns `{ spiffeId: 'spiffe://...' }`. The handler stamps
 *     `X-Kagent-Identity-Verified: <spiffeId>` on the success response.
 *   - When no peer cert was presented, the cert was not verified
 *     against a trusted CA, or no SPIFFE SAN was found, the resolver
 *     returns `null`. The handler omits the header — the agent-pod
 *     side records "UNVERIFIED" (which is the correct posture given
 *     the v0.4.3 substrate has not yet stood up SPIRE/mTLS in front
 *     of the gateway in the homelab).
 *
 * The resolver is OPTIONAL on ServerDeps. When omitted (today's HTTP-
 * only gateway), the handler never emits the header — the agent-pod's
 * UNVERIFIED branch handles it.
 *
 * IMPORTANT: the resolver MUST NOT fabricate a SPIFFE ID for non-mTLS
 * clients. Emitting a header without verified handshake material would
 * be a fail-OPEN posture inversion. Tests assert the no-mTLS path
 * never sees the header.
 */
export type MtlsIdentityResolver = (req: IncomingMessage) => { readonly spiffeId: string } | null;

export interface ServerDeps {
  readonly modelIndex: ModelIndex;
  readonly inFlight: InFlightCounter;
  readonly aimd: AimdController;
  readonly routerDeps: RouterDeps;
  readonly apiKeyLookup: ApiKeyLookup;
  /**
   * v0.1.12 — full repo handle for the /admin/keys REST surface.
   * `apiKeyLookup` above is the bearer-token auth path (one method,
   * `getByHash`); this is the admin-side write surface (`list`,
   * `insertAndReturn`, `revoke`). Kept as a separate dep so a deploy
   * can wire the read-only auth path without bringing in the admin
   * surface (e.g. a reader-only sidecar).
   */
  readonly apiKeyRepo: ApiKeyRepo;
  readonly usageRepo: UsageRepo;
  readonly adminToken: string;
  /**
   * M23 — optional read-only admin token. When set, `/admin/capacity`
   * and `/admin/usage` accept EITHER `adminToken` OR `adminReadToken`.
   * Key-management endpoints (`/admin/keys` POST/GET/DELETE) continue
   * to require the full `adminToken`. Workbench-api can be wired with
   * just the read token so a memory-disclosure CVE in the workbench
   * cannot mint/revoke arbitrary keys.
   */
  readonly adminReadToken?: string;
  /**
   * Runtime provider dispatch kill switch. Env controls the boot
   * default; /admin/provider-dispatch mutates this in memory so an
   * operator can stop LLM egress immediately without waiting for a
   * chart redeploy. Omitted in tests/dev means the admin control route
   * returns 503 and routerDeps remains the sole source of truth.
   */
  readonly providerDispatchControl?: ProviderDispatchControl;
  /**
   * Audit-rev2 M7 follow-up — optional mTLS identity resolver. When
   * present AND mTLS verified an SVID for the request, the handler
   * stamps `X-Kagent-Identity-Verified: <spiffeId>` on success
   * responses. When absent OR the resolver returns null (no verified
   * SVID), the header is omitted — the agent-pod's probe records
   * UNVERIFIED. NEVER stub-emit; the contract is "header iff verified
   * SVID."
   *
   * v0.4.3 substrate posture: SPIFFE/SPIRE integration in front of the
   * gateway is post-v0.4.3, so this resolver is unwired by default
   * today. The dep is shape-only forward compat with the agent-pod
   * side that's already parsing the header.
   */
  readonly mtlsIdentityResolver?: MtlsIdentityResolver;
  readonly readinessProbe: () => Promise<boolean>;
  /** Interval of the `: ping` comment on a `stream: true` chat reply (sse-reply.ts). Tests shorten it. */
  readonly ssePingMs?: number;
  /** Maximum request body size in bytes (defaults to `KAGENT_LLM_GATEWAY_MAX_BODY_BYTES` or 64 MiB). */
  readonly maxBodyBytes?: number;
}

function resolveMaxBodyBytes(override: number | undefined): number {
  if (typeof override === 'number' && Number.isInteger(override) && override > 0) {
    return override;
  }
  const raw = process.env.KAGENT_LLM_GATEWAY_MAX_BODY_BYTES;
  if (typeof raw === 'string' && raw.length > 0) {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  return MAX_BODY_BYTES;
}

export function buildHandler(
  deps: ServerDeps,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const maxBodyBytes = resolveMaxBodyBytes(deps.maxBodyBytes);
  return async function handle(req, res): Promise<void> {
    const url = req.url ?? '';
    const method = req.method ?? 'GET';

    // Liveness — always 200.
    if (method === 'GET' && url === '/healthz') {
      writeJson(res, 200, { status: 'ok' });
      return;
    }

    // Readiness — gated on runtime dependency health.
    if (method === 'GET' && url === '/readyz') {
      const ready = await deps.readinessProbe();
      writeJson(res, ready ? 200 : 503, { status: ready ? 'ready' : 'not_ready' });
      return;
    }

    if (method === 'GET' && url === '/v1/models') {
      const body: ModelListResponse = {
        object: 'list',
        data: deps.modelIndex.list().map((ep) => ({
          id: ep.spec.model,
          object: 'model' as const,
          created: 0,
          owned_by: ep.spec.backendKind,
        })),
      };
      writeJson(res, 200, body);
      return;
    }

    // ----- Admin endpoints -----
    // M23 — capacity + usage accept BOTH the full admin token AND the
    // optional read-only admin token (when configured). Key-management
    // endpoints (POST/GET/DELETE /admin/keys) continue to require the
    // full token.
    const adminExpectations = {
      fullToken: deps.adminToken,
      ...(typeof deps.adminReadToken === 'string' &&
        deps.adminReadToken.length > 0 && { readToken: deps.adminReadToken }),
    };
    if (method === 'GET' && url.startsWith('/admin/capacity')) {
      const auth = adminAuth(req, adminExpectations, 'read');
      if (!auth.ok) {
        writeJson(res, auth.statusCode ?? 401, {
          error: { message: auth.message ?? 'unauthorized' },
        });
        return;
      }
      const capacity = buildCapacityResponse(deps.modelIndex, deps.inFlight, deps.aimd);
      writeJson(res, 200, {
        rows: capacity.rows.map((row) => ({
          ...row,
          queued: queuedRequestCount(deps.routerDeps, row.model, row.endpoint),
        })),
      });
      return;
    }

    if (method === 'GET' && url.startsWith('/admin/usage')) {
      const auth = adminAuth(req, adminExpectations, 'read');
      if (!auth.ok) {
        writeJson(res, auth.statusCode ?? 401, {
          error: { message: auth.message ?? 'unauthorized' },
        });
        return;
      }
      try {
        const body = await buildUsageResponse(url, deps.usageRepo);
        writeJson(res, 200, body);
      } catch (err) {
        writeJson(res, 500, {
          error: { message: err instanceof Error ? err.message : String(err) },
        });
      }
      return;
    }

    if (method === 'GET' && url === '/admin/provider-dispatch') {
      const auth = adminAuth(req, adminExpectations, 'read');
      if (!auth.ok) {
        writeJson(res, auth.statusCode ?? 401, {
          error: { message: auth.message ?? 'unauthorized' },
        });
        return;
      }
      if (deps.providerDispatchControl === undefined) {
        writeJson(res, 503, {
          error: { message: 'provider dispatch control not configured' },
        });
        return;
      }
      writeJson(res, 200, providerDispatchControlResponse(deps.providerDispatchControl));
      return;
    }

    if (method === 'PATCH' && url === '/admin/provider-dispatch') {
      const auth = adminAuth(req, deps.adminToken);
      if (!auth.ok) {
        writeJson(res, auth.statusCode ?? 401, {
          error: { message: auth.message ?? 'unauthorized' },
        });
        return;
      }
      if (deps.providerDispatchControl === undefined) {
        writeJson(res, 503, {
          error: { message: 'provider dispatch control not configured' },
        });
        return;
      }
      let parsed: { readonly disabled: boolean };
      try {
        parsed = parseProviderDispatchControlBody(await readJsonBody(req, maxBodyBytes));
      } catch (err) {
        writeJson(res, 400, {
          error: { message: err instanceof Error ? err.message : String(err) },
        });
        return;
      }
      deps.providerDispatchControl.setDisabled(parsed.disabled);
      writeJson(res, 200, providerDispatchControlResponse(deps.providerDispatchControl));
      return;
    }

    // v0.1.12 — POST /admin/keys: mint a fresh sk-<random> key.
    // Returns the plaintext exactly once + the stored hash + assigned id.
    if (method === 'POST' && url === '/admin/keys') {
      const auth = adminAuth(req, deps.adminToken);
      if (!auth.ok) {
        writeJson(res, auth.statusCode ?? 401, {
          error: { message: auth.message ?? 'unauthorized' },
        });
        return;
      }
      let raw: unknown;
      try {
        raw = await readJsonBody(req, maxBodyBytes);
      } catch (err) {
        writeJson(res, 400, {
          error: { message: err instanceof Error ? err.message : String(err) },
        });
        return;
      }
      let body;
      try {
        body = parseCreateApiKeyBody(raw);
      } catch (err) {
        writeJson(res, 400, {
          error: { message: err instanceof Error ? err.message : String(err) },
        });
        return;
      }
      try {
        const created = await handleCreateApiKey(body, deps.apiKeyRepo);
        writeJson(res, 200, created);
      } catch (err) {
        writeJson(res, 500, {
          error: { message: err instanceof Error ? err.message : String(err) },
        });
      }
      return;
    }

    // v0.1.12 — GET /admin/keys: list every key in admin-projection
    // shape (no plaintext, no key_hash; only the hash prefix is shown).
    if (
      method === 'GET' &&
      url.startsWith('/admin/keys') &&
      parseRevokeIdFromUrl(url) === undefined
    ) {
      const auth = adminAuth(req, deps.adminToken);
      if (!auth.ok) {
        writeJson(res, auth.statusCode ?? 401, {
          error: { message: auth.message ?? 'unauthorized' },
        });
        return;
      }
      try {
        const body = await handleListApiKeys(deps.apiKeyRepo);
        writeJson(res, 200, body);
      } catch (err) {
        writeJson(res, 500, {
          error: { message: err instanceof Error ? err.message : String(err) },
        });
      }
      return;
    }

    // v0.1.12 — DELETE /admin/keys/:id: soft-delete via UPDATE
    // status='revoked' + revoked_at=NOW(). 404 when no row matches.
    if (method === 'DELETE' && url.startsWith('/admin/keys/')) {
      const auth = adminAuth(req, deps.adminToken);
      if (!auth.ok) {
        writeJson(res, auth.statusCode ?? 401, {
          error: { message: auth.message ?? 'unauthorized' },
        });
        return;
      }
      const id = parseRevokeIdFromUrl(url);
      if (id === undefined) {
        writeJson(res, 400, { error: { message: 'expected /admin/keys/:id' } });
        return;
      }
      // M19 — validate `:id` is a positive decimal BIGSERIAL before
      // hitting Postgres. The pg query is parameterized (safe from
      // SQLi) but pg's BIGSERIAL cast throws on a non-numeric input,
      // surfacing as a 500 with the parse-error text leaking back to
      // the client. Reject early with a structured 400.
      const validation = validateRevokeId(id);
      if (!validation.ok) {
        writeJson(res, 400, {
          error: {
            message: validation.message ?? 'invalid id',
            type: 'invalid_request_error',
          },
        });
        return;
      }
      try {
        const result = await handleRevokeApiKey(id, deps.apiKeyRepo);
        if (!result.revoked) {
          writeJson(res, 404, { error: { message: `api key id=${id} not found` } });
          return;
        }
        writeJson(res, 200, result);
      } catch (err) {
        writeJson(res, 500, {
          error: { message: err instanceof Error ? err.message : String(err) },
        });
      }
      return;
    }

    // ----- /v1/chat/completions -----
    if (method === 'POST' && url === '/v1/chat/completions') {
      const auth = await authenticate(req, deps.apiKeyLookup);
      if (!auth.ok) {
        writeJson(res, auth.statusCode, createOpenAIError(auth.message, 'authentication_error'));
        return;
      }
      // H18 (MCALL sibling) — touch last_used_at on every successful
      // authentication so the admin-list view reflects key activity.
      // Fire-and-forget — a transient DB hiccup must NOT fail the
      // user-visible chat call. Best surface for diagnosis is an
      // operator log line.
      void deps.apiKeyRepo.touchLastUsed(auth.keyHash).catch((err: unknown) => {
        console.error('[llm-gateway] touchLastUsed failed:', err);
      });
      let body: ChatCompletionRequest;
      try {
        body = (await readJsonBody(req, maxBodyBytes)) as ChatCompletionRequest;
      } catch (err) {
        writeJson(
          res,
          err instanceof BodyTooLargeError ? 413 : 400,
          createOpenAIError(
            err instanceof Error ? err.message : String(err),
            'invalid_request_error',
          ),
        );
        return;
      }
      if (
        typeof body !== 'object' ||
        body === null ||
        typeof body.model !== 'string' ||
        !Array.isArray(body.messages)
      ) {
        writeJson(
          res,
          400,
          createOpenAIError('request must include model + messages', 'invalid_request_error'),
        );
        return;
      }
      const shorterTimeout = req.headers['x-kagent-request-timeout-ms'];
      const configuredTimeout = deps.routerDeps.requestTimeoutMs ?? DEFAULT_BACKEND_TIMEOUT_MS;
      const requestedTimeout =
        shorterTimeout === undefined ? configuredTimeout : Number(shorterTimeout);
      if (
        !Number.isSafeInteger(requestedTimeout) ||
        requestedTimeout <= 0 ||
        Array.isArray(shorterTimeout)
      ) {
        writeJson(
          res,
          400,
          createOpenAIError(
            'x-kagent-request-timeout-ms must be a positive integer',
            'invalid_request_error',
          ),
        );
        return;
      }
      const deadlineMs = Date.now() + Math.min(configuredTimeout, requestedTimeout);
      const caller = new AbortController();
      const disconnected = (): void => {
        if (!res.writableEnded) caller.abort();
      };
      res.once('close', disconnected);
      const headers = parseKagentHeaders(req);
      const requestId = `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      // `stream: true` buys the caller a connection that never goes quiet
      // (sse-reply.ts): the 200 is committed now, pings flow while the turn
      // runs, and the outcome below travels in-band. The identity header
      // describes the handshake, not the outcome, so it can go out first.
      const wantsStream = body.stream === true;
      if (wantsStream) maybeEmitIdentityHeader(req, res, deps.mtlsIdentityResolver);
      const sse = wantsStream ? openSse(res, deps.ssePingMs) : null;
      const out = (status: number, payload: unknown, retryAfterSec?: number): void => {
        if (sse !== null) {
          sse.finish(status, payload, retryAfterSec);
          return;
        }
        if (retryAfterSec !== undefined) res.setHeader('Retry-After', String(retryAfterSec));
        writeJson(res, status, payload);
      };
      const result = await route(deps.routerDeps, {
        requestId,
        abortSignal: caller.signal,
        deadlineMs,
        request: wantsStream ? { ...body, stream: false } : body,
        apiKeyPrefix: auth.keyPrefix,
        taskUid: headers.taskUid,
        agentName: headers.agentName,
      })
        .catch((err: unknown) => {
          // With the 200 already committed nothing else can end this response:
          // without this the caller would be pinged forever.
          if (sse === null) throw err;
          console.error('[llm-gateway] route threw on a streamed reply:', err);
          sse.finish(
            500,
            createOpenAIError(err instanceof Error ? err.message : String(err), 'server_error'),
          );
          return null;
        })
        .finally(() => {
          res.removeListener('close', disconnected);
        });
      if (result === null || res.destroyed) return;

      switch (result.kind) {
        case 'dispatched': {
          // Audit-rev2 M7 follow-up — emit X-Kagent-Identity-Verified
          // ONLY when the resolver actually verified an SVID for this
          // request. Absence on success means the agent-pod's probe
          // logs UNVERIFIED (per probeGatewayMtls). Never
          // fabricate; the security posture depends on this header
          // reflecting real handshake state.
          if (!wantsStream) maybeEmitIdentityHeader(req, res, deps.mtlsIdentityResolver);
          out(200, result.body);
          return;
        }
        case 'request_cancelled':
        case 'request_timeout':
          out(result.statusCode, createOpenAIError(result.message, 'server_error'));
          return;
        case 'at_cap':
          out(
            429,
            createOpenAIError(
              `model ${result.model} at capacity (in-flight=${String(result.inFlight)} cap=${String(result.currentCap)})`,
              'rate_limit_error',
            ),
            result.retryAfterSec,
          );
          return;
        case 'unknown_model':
          out(
            400,
            createOpenAIError(
              `unknown model: ${result.model} — no ModelEndpoint registered`,
              'invalid_request_error',
            ),
          );
          return;
        case 'backend_throttled':
          // H13 — propagate upstream backpressure as HTTP 429/503 +
          // Retry-After. agent-pod's chatWithRetry (with NH2's 30 s
          // cap) consumes Retry-After cleanly; without this branch a
          // raw upstream 429 would land as 502 and trigger an
          // immediate retry stampede.
          out(
            result.statusCode,
            createOpenAIError(
              `upstream ${result.backend} ${String(result.statusCode)} for ${result.model}: ${result.message}`,
              result.statusCode === 503 ? 'service_unavailable_error' : 'rate_limit_error',
            ),
            result.retryAfterSec,
          );
          return;
        case 'provider_dispatch_disabled':
          out(
            503,
            createOpenAIError(`${result.message} for ${result.model}`, 'service_unavailable_error'),
            result.retryAfterSec,
          );
          return;
        case 'provider_config_error':
          out(
            400,
            createOpenAIError(
              `provider configuration error for ${result.model}: ${result.message}`,
              'invalid_request_error',
              'model',
              'provider_config_error',
            ),
          );
          return;
        case 'provider_failure_backoff':
          out(
            503,
            createOpenAIError(
              `${result.message} (backend=${result.backend})`,
              'service_unavailable_error',
            ),
            result.retryAfterSec,
          );
          return;
        case 'dispatch_error':
          out(
            502,
            createOpenAIError(
              `backend error for ${result.model}: ${result.message}`,
              'server_error',
            ),
          );
          return;
        default: {
          const _exhaustive: never = result;
          writeJson(res, 500, {
            error: { message: `unhandled router result: ${String(_exhaustive)}` },
          });
          return;
        }
      }
    }

    writeJson(res, 404, { error: { message: 'not found' } });
  };
}

export interface StartedServer {
  readonly server: Server;
  close(): Promise<void>;
}

export function startServer(port: number, deps: ServerDeps): StartedServer {
  const handler = buildHandler(deps);
  const server = createServer((req, res) => {
    void handler(req, res).catch((err: unknown) => {
      console.error('[llm-gateway] handler threw:', err);
      try {
        writeJson(res, 500, {
          error: { message: err instanceof Error ? err.message : String(err) },
        });
      } catch {
        /* response already partly sent */
      }
    });
  });
  server.listen(port);
  return {
    server,
    close(): Promise<void> {
      return new Promise((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    },
  };
}

/* --------------------------------------------------------------------- */

function readJsonBody(req: IncomingMessage, maxBodyBytes: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let total = 0;
    let rejected = false;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      if (rejected) return;
      total += chunk.byteLength;
      if (total > maxBodyBytes) {
        rejected = true;
        chunks.length = 0;
        reject(new BodyTooLargeError(maxBodyBytes));
        // Keep draining (no destroy) so the 413 actually reaches the client.
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (rejected) return;
      if (total === 0) {
        reject(new Error('request body is empty'));
        return;
      }
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(JSON.parse(text));
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    req.on('error', (err) => reject(err));
  });
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload, 'utf8').toString(),
  });
  res.end(payload);
}

/**
 * Audit-rev2 M7 follow-up — gateway-side `X-Kagent-Identity-Verified`
 * header emitter. Stamps the header iff the resolver returns a non-null
 * SPIFFE id for the request. Absence is the safe posture (agent-pod
 * probe logs UNVERIFIED).
 *
 * Exported for unit-level tests that drive the resolver contract
 * without booting the full chat-completions dispatch path.
 *
 * The header is set via `res.setHeader` BEFORE the eventual
 * `res.writeHead(...)` in `writeJson`. Per Node http docs, setHeader-
 * supplied values are preserved across writeHead unless writeHead's
 * second argument supplies the same field, which `writeJson` does not
 * for `X-Kagent-Identity-Verified`.
 */
export function maybeEmitIdentityHeader(
  req: IncomingMessage,
  res: ServerResponse,
  resolver: MtlsIdentityResolver | undefined,
): void {
  if (resolver === undefined) return;
  const identity = resolver(req);
  if (identity === null) return;
  res.setHeader('X-Kagent-Identity-Verified', identity.spiffeId);
}
