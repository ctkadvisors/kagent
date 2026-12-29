/**
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Chris Knuteson
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentTask } from './crds/index.js';
import {
  BoundedSeenSet,
  buildJobSpecOptionsFromEnv,
  parseModelClassesEnv,
  seedIdempotencyCacheFromInformer,
} from './main.js';
import { IdempotencyCache } from './task-admission.js';

/**
 * Snapshot/restore the env vars this suite mutates so tests stay
 * isolated. `process.env` is shared global state.
 */
const TOUCHED_VARS = [
  'KAGENT_AGENT_POD_LITELLM_BASE_URL',
  'KAGENT_AGENT_POD_LITELLM_API_KEY',
  'KAGENT_AGENT_POD_LITELLM_API_KEY_SECRET_NAME',
  'KAGENT_AGENT_POD_LITELLM_API_KEY_SECRET_KEY',
  'KAGENT_AGENT_POD_TOOL_GATEWAY_URL',
  'KAGENT_LLM_GATEWAY_BASE_URL',
  'KAGENT_LLM_GATEWAY_API_KEY',
  'KAGENT_LLM_GATEWAY_API_KEY_SECRET_NAME',
  'KAGENT_LLM_GATEWAY_API_KEY_SECRET_KEY',
  'KAGENT_AGENT_POD_LANGFUSE_HOST',
  'KAGENT_AGENT_POD_LANGFUSE_PUBLIC_KEY',
  'KAGENT_AGENT_POD_LANGFUSE_PUBLIC_KEY_SECRET_NAME',
  'KAGENT_AGENT_POD_LANGFUSE_PUBLIC_KEY_SECRET_KEY',
  'KAGENT_AGENT_POD_LANGFUSE_SECRET_KEY',
  'KAGENT_AGENT_POD_LANGFUSE_SECRET_KEY_SECRET_NAME',
  'KAGENT_AGENT_POD_LANGFUSE_SECRET_KEY_SECRET_KEY',
  'KAGENT_AGENT_POD_OTLP_HEADERS',
  'KAGENT_AGENT_POD_OTLP_HEADERS_SECRET_NAME',
  'KAGENT_AGENT_POD_OTLP_HEADERS_SECRET_KEY',
  'KAGENT_AUDIT_NATS_URL',
  // v0.1 P3 wire-up — artifact PVC plumbing.
  'KAGENT_ARTIFACT_PVC_NAME',
  'KAGENT_ARTIFACT_MOUNT_PATH',
  'KAGENT_ARTIFACT_MAX_BYTES',
  // Phase-2 modelClass — chart-supplied logical→physical model map.
  'KAGENT_AGENT_MODEL_CLASSES_JSON',
  // Audit BLOCKER #1 (C2.1) — capability mount required-by-default
  // opt-out flag forwarded from operator chart into spawned agent-pods.
  'KAGENT_CAPABILITY_ALLOW_MISSING',
  // v0.1.9 context-awareness — threshold env vars (Pieces 3 + 4).
  'KAGENT_CONTEXT_SAFETY_THRESHOLD',
  'KAGENT_CONTEXT_PRESSURE_THRESHOLD',
  // Audit-rev2 M12 follow-up — blackboard cap-claim trapdoor flag.
  'KAGENT_AGENT_POD_BLACKBOARD_FAIL_OPEN',
  // Audit-rev2 L5 — security-context env vars (fail-closed parser).
  'KAGENT_AGENT_POD_SECURITY_CONTEXT',
  'KAGENT_AGENT_POD_CONTAINER_SECURITY_CONTEXT',
  // Spawned agent-pod placement & resources.
  'KAGENT_AGENT_POD_NODE_SELECTOR_JSON',
  'KAGENT_AGENT_POD_RESOURCES_JSON',
] as const;

let snapshot: Partial<Record<(typeof TOUCHED_VARS)[number], string | undefined>>;

beforeEach(() => {
  snapshot = {};
  for (const k of TOUCHED_VARS) {
    snapshot[k] = process.env[k];
    delete process.env[k];
  }
});

afterEach(() => {
  for (const k of TOUCHED_VARS) {
    if (snapshot[k] === undefined) delete process.env[k];
    else process.env[k] = snapshot[k];
  }
});

/**
 * Each entry rendered into `BuildJobSpecOptions.extraEnv` is one of:
 *   - inline plaintext: { name, value }
 *   - secret-ref:       { name, valueFrom: { secretKeyRef: { name, key } } }
 * Tests use this loose shape so they can grep for either surface
 * without re-importing the EnvVarSpec union.
 */
type ExtraEnvEntry = {
  name: string;
  value?: string;
  valueFrom?: {
    secretKeyRef?: { name: string; key: string };
  };
};

function findEnv(extraEnv: readonly ExtraEnvEntry[], name: string): string | undefined {
  return extraEnv.find((e) => e.name === name)?.value;
}

function findEnvEntry(extraEnv: readonly ExtraEnvEntry[], name: string): ExtraEnvEntry | undefined {
  return extraEnv.find((e) => e.name === name);
}

describe('buildJobSpecOptionsFromEnv — LLM endpoint resolution', () => {
  it('forwards KAGENT_AGENT_POD_LITELLM_BASE_URL into spawned-Job env when gateway is unset', () => {
    process.env.KAGENT_AGENT_POD_LITELLM_BASE_URL = 'http://lm-studio.local:1234/v1';
    process.env.KAGENT_AGENT_POD_LITELLM_API_KEY = 'lm-key';

    const opts = buildJobSpecOptionsFromEnv();
    const env = opts.extraEnv ?? [];
    expect(findEnv(env, 'KAGENT_LITELLM_BASE_URL')).toBe('http://lm-studio.local:1234/v1');
    expect(findEnv(env, 'KAGENT_LITELLM_API_KEY')).toBe('lm-key');
  });

  it('overrides KAGENT_LITELLM_BASE_URL with the gateway URL when KAGENT_LLM_GATEWAY_BASE_URL is set', () => {
    process.env.KAGENT_AGENT_POD_LITELLM_BASE_URL = 'http://lm-studio.local:1234/v1';
    process.env.KAGENT_AGENT_POD_LITELLM_API_KEY = 'lm-key';
    process.env.KAGENT_LLM_GATEWAY_BASE_URL =
      'http://kagent-llm-gateway.kagent-system.svc.cluster.local:4000/v1';
    process.env.KAGENT_LLM_GATEWAY_API_KEY = 'gw-key';

    const opts = buildJobSpecOptionsFromEnv();
    const env = opts.extraEnv ?? [];
    expect(findEnv(env, 'KAGENT_LITELLM_BASE_URL')).toBe(
      'http://kagent-llm-gateway.kagent-system.svc.cluster.local:4000/v1',
    );
    expect(findEnv(env, 'KAGENT_LITELLM_API_KEY')).toBe('gw-key');
    // Critically: NO duplicate KAGENT_LITELLM_BASE_URL — Kubernetes
    // would reject the pod spec for duplicate env names.
    const baseUrlCount = env.filter((e) => e.name === 'KAGENT_LITELLM_BASE_URL').length;
    expect(baseUrlCount).toBe(1);
    const apiKeyCount = env.filter((e) => e.name === 'KAGENT_LITELLM_API_KEY').length;
    expect(apiKeyCount).toBe(1);
  });

  it('omits the API key entirely when neither litellm nor gateway key is set', () => {
    process.env.KAGENT_AGENT_POD_LITELLM_BASE_URL = 'http://anon.local/v1';

    const opts = buildJobSpecOptionsFromEnv();
    const env = opts.extraEnv ?? [];
    expect(findEnv(env, 'KAGENT_LITELLM_BASE_URL')).toBe('http://anon.local/v1');
    expect(findEnv(env, 'KAGENT_LITELLM_API_KEY')).toBeUndefined();
  });

  it('falls back to gateway URL with no API key when gateway is set without a key', () => {
    process.env.KAGENT_LLM_GATEWAY_BASE_URL = 'http://gw.local/v1';
    // Note: NO gateway API key, NO litellm key.

    const opts = buildJobSpecOptionsFromEnv();
    const env = opts.extraEnv ?? [];
    expect(findEnv(env, 'KAGENT_LITELLM_BASE_URL')).toBe('http://gw.local/v1');
    expect(findEnv(env, 'KAGENT_LITELLM_API_KEY')).toBeUndefined();
  });

  it('omits both when neither litellm nor gateway URL is set', () => {
    const opts = buildJobSpecOptionsFromEnv();
    const env = opts.extraEnv ?? [];
    expect(findEnv(env, 'KAGENT_LITELLM_BASE_URL')).toBeUndefined();
    expect(findEnv(env, 'KAGENT_LITELLM_API_KEY')).toBeUndefined();
  });
});

describe('buildJobSpecOptionsFromEnv — audit forwarding', () => {
  it('forwards KAGENT_AUDIT_NATS_URL into spawned agent-pods', () => {
    process.env.KAGENT_AUDIT_NATS_URL = 'nats://nats.kagent-system.svc.cluster.local:4222';

    const opts = buildJobSpecOptionsFromEnv();
    const env = opts.extraEnv ?? [];
    expect(findEnv(env, 'KAGENT_AUDIT_NATS_URL')).toBe(
      'nats://nats.kagent-system.svc.cluster.local:4222',
    );
  });
});

describe('buildJobSpecOptionsFromEnv — tool runtime gateway forwarding', () => {
  it('forwards KAGENT_AGENT_POD_TOOL_GATEWAY_URL into spawned Jobs as KAGENT_TOOL_GATEWAY_URL', () => {
    process.env.KAGENT_AGENT_POD_TOOL_GATEWAY_URL =
      'http://kagent-tool-gateway.kagent-system.svc.cluster.local:8080';

    const opts = buildJobSpecOptionsFromEnv();
    const env = opts.extraEnv ?? [];
    expect(findEnv(env, 'KAGENT_TOOL_GATEWAY_URL')).toBe(
      'http://kagent-tool-gateway.kagent-system.svc.cluster.local:8080',
    );
  });

  it('omits KAGENT_TOOL_GATEWAY_URL when the operator env is unset', () => {
    const opts = buildJobSpecOptionsFromEnv();
    const env = opts.extraEnv ?? [];
    expect(findEnv(env, 'KAGENT_TOOL_GATEWAY_URL')).toBeUndefined();
  });
});

/* =====================================================================
 * Audit BLOCKER #1 (C2.1, docs/AUDIT-2026-05-06.md) — capability mount
 * is required-by-default. The chart's `agentPod.capability.allowMissing`
 * value is projected onto the operator deployment as
 * KAGENT_CAPABILITY_ALLOW_MISSING; the operator MUST forward it onto
 * every spawned agent-pod's env so the agent-pod's `loadCapabilityOptional`
 * sees the same source of truth at boot. Default is "false" (loud-fail
 * when the JWT mount is missing); chart override of "true" is the
 * fail-open opt-out and surfaces a runtime WARN in the agent-pod.
 * ===================================================================== */
describe('buildJobSpecOptionsFromEnv — capability allow-missing forwarding (audit C2.1 BLOCKER #1)', () => {
  it('forwards KAGENT_CAPABILITY_ALLOW_MISSING=true into spawned agent-pods when set on the operator', () => {
    process.env.KAGENT_CAPABILITY_ALLOW_MISSING = 'true';

    const opts = buildJobSpecOptionsFromEnv();
    const env = opts.extraEnv ?? [];
    expect(findEnv(env, 'KAGENT_CAPABILITY_ALLOW_MISSING')).toBe('true');
  });

  it('forwards KAGENT_CAPABILITY_ALLOW_MISSING=false into spawned agent-pods (default chart posture)', () => {
    process.env.KAGENT_CAPABILITY_ALLOW_MISSING = 'false';

    const opts = buildJobSpecOptionsFromEnv();
    const env = opts.extraEnv ?? [];
    expect(findEnv(env, 'KAGENT_CAPABILITY_ALLOW_MISSING')).toBe('false');
  });
});

/* =====================================================================
 * v0.1.9 context-awareness Piece 1 — threshold env var forwarding.
 *
 * The chart projects `agentPod.contextSafetyThreshold` (default 0.95)
 * and `agentPod.contextPressureThreshold` (default 0.7) onto the
 * operator deployment as KAGENT_CONTEXT_SAFETY_THRESHOLD and
 * KAGENT_CONTEXT_PRESSURE_THRESHOLD. The operator forwards both
 * verbatim onto every spawned agent-pod's env so the in-pod agent-loop
 * (Pieces 3 + 4 in @kagent/agent-loop) reads the same source of truth.
 * Per docs/CONTEXT-AWARENESS.md §4.1.
 * ===================================================================== */
describe('buildJobSpecOptionsFromEnv — context-awareness threshold forwarding (v0.1.9)', () => {
  it('forwards KAGENT_CONTEXT_SAFETY_THRESHOLD into spawned agent-pods when set on the operator', () => {
    process.env.KAGENT_CONTEXT_SAFETY_THRESHOLD = '0.95';

    const opts = buildJobSpecOptionsFromEnv();
    const env = opts.extraEnv ?? [];
    expect(findEnv(env, 'KAGENT_CONTEXT_SAFETY_THRESHOLD')).toBe('0.95');
  });

  it('forwards KAGENT_CONTEXT_PRESSURE_THRESHOLD into spawned agent-pods when set on the operator', () => {
    process.env.KAGENT_CONTEXT_PRESSURE_THRESHOLD = '0.7';

    const opts = buildJobSpecOptionsFromEnv();
    const env = opts.extraEnv ?? [];
    expect(findEnv(env, 'KAGENT_CONTEXT_PRESSURE_THRESHOLD')).toBe('0.7');
  });

  it('forwards both threshold env vars together when both are set (chart default posture)', () => {
    process.env.KAGENT_CONTEXT_SAFETY_THRESHOLD = '0.95';
    process.env.KAGENT_CONTEXT_PRESSURE_THRESHOLD = '0.7';

    const opts = buildJobSpecOptionsFromEnv();
    const env = opts.extraEnv ?? [];
    expect(findEnv(env, 'KAGENT_CONTEXT_SAFETY_THRESHOLD')).toBe('0.95');
    expect(findEnv(env, 'KAGENT_CONTEXT_PRESSURE_THRESHOLD')).toBe('0.7');
  });

  it('omits both threshold env vars when neither is set on the operator', () => {
    // No env vars set in this test (afterEach clears them).
    const opts = buildJobSpecOptionsFromEnv();
    const env = opts.extraEnv ?? [];
    expect(findEnv(env, 'KAGENT_CONTEXT_SAFETY_THRESHOLD')).toBeUndefined();
    expect(findEnv(env, 'KAGENT_CONTEXT_PRESSURE_THRESHOLD')).toBeUndefined();
  });

  it('forwards a non-default threshold value verbatim (operator does not validate)', () => {
    // The agent-pod's env parser is the validation gate; the operator
    // is a passthrough. Tightening the threshold to 0.5 should land
    // on the spawned pod's env unchanged.
    process.env.KAGENT_CONTEXT_SAFETY_THRESHOLD = '0.5';

    const opts = buildJobSpecOptionsFromEnv();
    const env = opts.extraEnv ?? [];
    expect(findEnv(env, 'KAGENT_CONTEXT_SAFETY_THRESHOLD')).toBe('0.5');
  });
});

/* =====================================================================
 * Audit-rev2 M12 follow-up — blackboard fail-open trapdoor forwarding.
 *
 * The chart's `agentPod.blackboard.failOpen=true` (gated at chart-render
 * time on `agentPod.blackboard.acknowledgeUnsafe=true`) projects
 * `KAGENT_AGENT_POD_BLACKBOARD_FAIL_OPEN=true` onto the operator
 * deployment. The operator MUST re-emit it as KAGENT_BLACKBOARD_FAIL_OPEN
 * onto every spawned agent-pod's env so the agent-pod's
 * main.ts blackboard-claim default-deny path knows to flip to
 * {read: ['*'], write: ['*']}. Default off — the env stays absent on
 * every spawned pod and the agent-pod default-deny path holds.
 * ===================================================================== */
describe('buildJobSpecOptionsFromEnv — blackboard fail-open forwarding (audit-rev2 M12 follow-up)', () => {
  it('forwards KAGENT_BLACKBOARD_FAIL_OPEN onto spawned-Job env when chart sets failOpen=true', () => {
    process.env.KAGENT_AGENT_POD_BLACKBOARD_FAIL_OPEN = 'true';

    const opts = buildJobSpecOptionsFromEnv();
    const env = opts.extraEnv ?? [];
    expect(findEnv(env, 'KAGENT_BLACKBOARD_FAIL_OPEN')).toBe('true');
  });

  it('omits KAGENT_BLACKBOARD_FAIL_OPEN when the chart-side flag is unset (default-deny posture)', () => {
    // No env set; afterEach cleared previous test's value.
    const opts = buildJobSpecOptionsFromEnv();
    const env = opts.extraEnv ?? [];
    expect(findEnv(env, 'KAGENT_BLACKBOARD_FAIL_OPEN')).toBeUndefined();
  });

  it('omits KAGENT_BLACKBOARD_FAIL_OPEN when the chart-side flag is "false" verbatim (literal-true gate)', () => {
    // The agent-pod treats only "true" as on; the operator's forward
    // gate uses the same exact-string comparison.
    process.env.KAGENT_AGENT_POD_BLACKBOARD_FAIL_OPEN = 'false';

    const opts = buildJobSpecOptionsFromEnv();
    const env = opts.extraEnv ?? [];
    expect(findEnv(env, 'KAGENT_BLACKBOARD_FAIL_OPEN')).toBeUndefined();
  });
});

/* =====================================================================
 * v0.1.8 — secret-hygiene. Brief §1: when the operator's own env was
 * sourced from a secretRef (chart sets `<NAME>_SECRET_NAME` +
 * `<NAME>_SECRET_KEY` alongside the env), the operator forwards the
 * spawned-Job env as a secretKeyRef rather than copying the resolved
 * plaintext value.
 *
 * Convention: for every sensitive operator env var `<NAME>`, the chart
 * exposes two side env vars holding the original Secret coordinates:
 *   `<NAME>_SECRET_NAME`  → Secret name in the operator's release ns
 *   `<NAME>_SECRET_KEY`   → key within that Secret
 * When both are non-empty, the operator constructs a secretKeyRef
 * entry and OMITS the inline plaintext value entry — even if the
 * resolved env is also present (it would be, since K8s injects via
 * envFrom). This keeps the rendered Job spec free of any plaintext for
 * names matching /KEY|SECRET/i, the contract the unit test in
 * job-spec.test.ts pins.
 * ===================================================================== */

describe('buildJobSpecOptionsFromEnv — secret-hygiene (v0.1.8)', () => {
  it('forwards LiteLLM API key as a secretKeyRef when the chart provides _SECRET_NAME + _SECRET_KEY', () => {
    process.env.KAGENT_AGENT_POD_LITELLM_BASE_URL = 'http://lm-studio.local:1234/v1';
    // The plaintext is also injected via envFrom (K8s does it); the
    // operator MUST ignore it in favor of the secret-ref hint.
    process.env.KAGENT_AGENT_POD_LITELLM_API_KEY = 'lm-key-resolved';
    process.env.KAGENT_AGENT_POD_LITELLM_API_KEY_SECRET_NAME = 'cloudflare-ai-gateway';
    process.env.KAGENT_AGENT_POD_LITELLM_API_KEY_SECRET_KEY = 'api-key';

    const opts = buildJobSpecOptionsFromEnv();
    const env = (opts.extraEnv ?? []) as ExtraEnvEntry[];
    const apiKeyEntry = findEnvEntry(env, 'KAGENT_LITELLM_API_KEY');
    expect(apiKeyEntry).toBeDefined();
    expect(apiKeyEntry?.value).toBeUndefined();
    expect(apiKeyEntry?.valueFrom?.secretKeyRef?.name).toBe('cloudflare-ai-gateway');
    expect(apiKeyEntry?.valueFrom?.secretKeyRef?.key).toBe('api-key');
  });

  it('forwards LLM-gateway API key as a secretKeyRef when chart provides the hints', () => {
    process.env.KAGENT_LLM_GATEWAY_BASE_URL = 'http://gw/v1';
    process.env.KAGENT_LLM_GATEWAY_API_KEY = 'gw-resolved-token';
    process.env.KAGENT_LLM_GATEWAY_API_KEY_SECRET_NAME = 'kagent-llm-gateway-token';
    process.env.KAGENT_LLM_GATEWAY_API_KEY_SECRET_KEY = 'token';

    const opts = buildJobSpecOptionsFromEnv();
    const env = (opts.extraEnv ?? []) as ExtraEnvEntry[];
    const apiKeyEntry = findEnvEntry(env, 'KAGENT_LITELLM_API_KEY');
    expect(apiKeyEntry?.value).toBeUndefined();
    expect(apiKeyEntry?.valueFrom?.secretKeyRef?.name).toBe('kagent-llm-gateway-token');
    expect(apiKeyEntry?.valueFrom?.secretKeyRef?.key).toBe('token');
  });

  it('forwards Langfuse public + secret keys as secretKeyRefs when chart provides the hints', () => {
    process.env.KAGENT_AGENT_POD_LANGFUSE_HOST = 'http://lf';
    process.env.KAGENT_AGENT_POD_LANGFUSE_PUBLIC_KEY = 'pk-resolved';
    process.env.KAGENT_AGENT_POD_LANGFUSE_PUBLIC_KEY_SECRET_NAME = 'langfuse-creds';
    process.env.KAGENT_AGENT_POD_LANGFUSE_PUBLIC_KEY_SECRET_KEY = 'public';
    process.env.KAGENT_AGENT_POD_LANGFUSE_SECRET_KEY = 'sk-resolved';
    process.env.KAGENT_AGENT_POD_LANGFUSE_SECRET_KEY_SECRET_NAME = 'langfuse-creds';
    process.env.KAGENT_AGENT_POD_LANGFUSE_SECRET_KEY_SECRET_KEY = 'secret';

    const opts = buildJobSpecOptionsFromEnv();
    const env = (opts.extraEnv ?? []) as ExtraEnvEntry[];

    const pkEntry = findEnvEntry(env, 'KAGENT_LANGFUSE_PUBLIC_KEY');
    expect(pkEntry?.value).toBeUndefined();
    expect(pkEntry?.valueFrom?.secretKeyRef?.name).toBe('langfuse-creds');
    expect(pkEntry?.valueFrom?.secretKeyRef?.key).toBe('public');

    const skEntry = findEnvEntry(env, 'KAGENT_LANGFUSE_SECRET_KEY');
    expect(skEntry?.value).toBeUndefined();
    expect(skEntry?.valueFrom?.secretKeyRef?.name).toBe('langfuse-creds');
    expect(skEntry?.valueFrom?.secretKeyRef?.key).toBe('secret');
  });

  it('forwards OTLP headers as a secretKeyRef when chart provides the hints (bearer token typically lives there)', () => {
    process.env.KAGENT_AGENT_POD_OTLP_HEADERS =
      'authorization=Bearer%20resolved,x-langfuse-ingestion-version=4';
    process.env.KAGENT_AGENT_POD_OTLP_HEADERS_SECRET_NAME = 'otel-headers';
    process.env.KAGENT_AGENT_POD_OTLP_HEADERS_SECRET_KEY = 'headers';

    const opts = buildJobSpecOptionsFromEnv();
    const env = (opts.extraEnv ?? []) as ExtraEnvEntry[];
    const hdrEntry = findEnvEntry(env, 'OTEL_EXPORTER_OTLP_HEADERS');
    expect(hdrEntry?.value).toBeUndefined();
    expect(hdrEntry?.valueFrom?.secretKeyRef?.name).toBe('otel-headers');
    expect(hdrEntry?.valueFrom?.secretKeyRef?.key).toBe('headers');
  });

  it('falls back to plaintext value: when only the resolved env is present (deprecated path; NOTES.txt warns)', () => {
    // Deprecated path: NOTES.txt prints a loud warning so single-tenant
    // dev installs that haven't migrated to secretRefs still work end-
    // to-end. Ops grep `kubectl get pod ... | grep value:` will surface
    // these immediately.
    process.env.KAGENT_AGENT_POD_LITELLM_BASE_URL = 'http://lm';
    process.env.KAGENT_AGENT_POD_LITELLM_API_KEY = 'plain-old-key';

    const opts = buildJobSpecOptionsFromEnv();
    const env = (opts.extraEnv ?? []) as ExtraEnvEntry[];
    const apiKeyEntry = findEnvEntry(env, 'KAGENT_LITELLM_API_KEY');
    expect(apiKeyEntry?.value).toBe('plain-old-key');
    expect(apiKeyEntry?.valueFrom).toBeUndefined();
  });

  it('omits the env entirely when no plaintext AND no secret-ref hints are set', () => {
    process.env.KAGENT_AGENT_POD_LITELLM_BASE_URL = 'http://lm';
    // Nothing else.

    const opts = buildJobSpecOptionsFromEnv();
    const env = (opts.extraEnv ?? []) as ExtraEnvEntry[];
    expect(findEnvEntry(env, 'KAGENT_LITELLM_API_KEY')).toBeUndefined();
  });

  it('rendered extraEnv has ZERO inline value: entries for any name matching /KEY|SECRET/i when secret-ref hints set everywhere', () => {
    // The validation criterion from the brief: rendered Job spec must
    // contain zero `value:` entries for any name matching the
    // sensitive-name regex once the chart provides secret hints for
    // every secret. This test pins the operator's main.ts contribution
    // to that contract.
    process.env.KAGENT_AGENT_POD_LITELLM_BASE_URL = 'http://lm';
    process.env.KAGENT_AGENT_POD_LITELLM_API_KEY = 'p1';
    process.env.KAGENT_AGENT_POD_LITELLM_API_KEY_SECRET_NAME = 's1';
    process.env.KAGENT_AGENT_POD_LITELLM_API_KEY_SECRET_KEY = 'k1';

    process.env.KAGENT_AGENT_POD_LANGFUSE_HOST = 'http://lf';
    process.env.KAGENT_AGENT_POD_LANGFUSE_PUBLIC_KEY = 'p2';
    process.env.KAGENT_AGENT_POD_LANGFUSE_PUBLIC_KEY_SECRET_NAME = 's2';
    process.env.KAGENT_AGENT_POD_LANGFUSE_PUBLIC_KEY_SECRET_KEY = 'k2';
    process.env.KAGENT_AGENT_POD_LANGFUSE_SECRET_KEY = 'p3';
    process.env.KAGENT_AGENT_POD_LANGFUSE_SECRET_KEY_SECRET_NAME = 's3';
    process.env.KAGENT_AGENT_POD_LANGFUSE_SECRET_KEY_SECRET_KEY = 'k3';

    process.env.KAGENT_AGENT_POD_OTLP_HEADERS = 'authorization=Bearer%20x';
    process.env.KAGENT_AGENT_POD_OTLP_HEADERS_SECRET_NAME = 's4';
    process.env.KAGENT_AGENT_POD_OTLP_HEADERS_SECRET_KEY = 'k4';

    const opts = buildJobSpecOptionsFromEnv();
    const env = (opts.extraEnv ?? []) as ExtraEnvEntry[];
    const sensitive = /(?:KEY|SECRET)/i;
    const offenders = env.filter(
      (e) => sensitive.test(e.name) && typeof e.value === 'string' && e.value.length > 0,
    );
    expect(offenders).toEqual([]);
  });
});

/* =====================================================================
 * v0.1 P3 wire-up — artifact PVC plumbing.
 *
 * The operator's deployment.yaml stamps `KAGENT_ARTIFACT_PVC_NAME`,
 * `KAGENT_ARTIFACT_MOUNT_PATH`, and `KAGENT_ARTIFACT_MAX_BYTES` onto
 * the operator's own env (gated on `agentPod.artifactStorage.enabled`).
 * `buildJobSpecOptionsFromEnv` reads them and produces an `artifactPvc`
 * block that `buildJobSpec` then renders into every spawned Job's env
 * + volume mount.
 * ===================================================================== */

describe('buildJobSpecOptionsFromEnv — artifactPvc plumbing (P3)', () => {
  it('omits artifactPvc entirely when KAGENT_ARTIFACT_PVC_NAME is unset', () => {
    const opts = buildJobSpecOptionsFromEnv();
    expect(opts.artifactPvc).toBeUndefined();
  });

  it('threads claimName + mountPath + maxBytes when all three env vars are set', () => {
    process.env.KAGENT_ARTIFACT_PVC_NAME = 'kagent-artifacts';
    process.env.KAGENT_ARTIFACT_MOUNT_PATH = '/var/kagent/artifacts';
    process.env.KAGENT_ARTIFACT_MAX_BYTES = '26214400';

    const opts = buildJobSpecOptionsFromEnv();
    expect(opts.artifactPvc).toEqual({
      claimName: 'kagent-artifacts',
      mountPath: '/var/kagent/artifacts',
      maxBytes: 26214400,
    });
  });

  it('omits maxBytes when KAGENT_ARTIFACT_MAX_BYTES is unset', () => {
    process.env.KAGENT_ARTIFACT_PVC_NAME = 'kagent-artifacts';
    process.env.KAGENT_ARTIFACT_MOUNT_PATH = '/var/kagent/artifacts';

    const opts = buildJobSpecOptionsFromEnv();
    expect(opts.artifactPvc).toEqual({
      claimName: 'kagent-artifacts',
      mountPath: '/var/kagent/artifacts',
    });
    expect((opts.artifactPvc as { maxBytes?: unknown }).maxBytes).toBeUndefined();
  });

  it('drops malformed maxBytes values silently (operator falls through to agent-pod default)', () => {
    process.env.KAGENT_ARTIFACT_PVC_NAME = 'kagent-artifacts';
    for (const bad of ['', '0', '-1', 'NaN', 'big', '12.5']) {
      process.env.KAGENT_ARTIFACT_MAX_BYTES = bad;
      const opts = buildJobSpecOptionsFromEnv();
      expect((opts.artifactPvc as { maxBytes?: unknown }).maxBytes).toBeUndefined();
    }
  });
});

/* =====================================================================
 * Phase-2 modelClass — KAGENT_AGENT_MODEL_CLASSES_JSON parser.
 *
 * The chart's deployment.yaml projects `agent.modelClasses` (a YAML
 * map) into the operator pod via `toJson | quote`. main.ts parses
 * once at boot and threads the parsed map into BuildJobSpecOptions.
 *
 * Contract per docs/MODEL-ROUTING.md + brief:
 *   - Empty / unset env → empty map (`{}`).
 *   - Non-JSON → throw (operator boot fail-loud, CrashLoop visible).
 *   - JSON with non-string values → drop those entries (warn-log;
 *     keep the well-formed ones).
 * ===================================================================== */

describe('parseModelClassesEnv — Phase-2 modelClass map parser', () => {
  it('returns an empty map when the env var is unset', () => {
    expect(parseModelClassesEnv(undefined)).toEqual({});
  });

  it('returns an empty map when the env var is the empty string', () => {
    expect(parseModelClassesEnv('')).toEqual({});
  });

  it('parses a well-formed JSON object with string values; normalizes to { model } entries', () => {
    // Pre-v0.1.9 wire format: bare string entries. The parser
    // normalizes these to `{ model: <string> }` objects so downstream
    // consumers see a uniform entry shape regardless of chart vintage.
    const raw = JSON.stringify({
      'tool-caller-default': 'workers-ai/@cf/meta/llama-4-scout-17b-16e-instruct',
      'text-generator-default': 'ollama/nemotron-3-nano:4b',
    });
    expect(parseModelClassesEnv(raw)).toEqual({
      'tool-caller-default': { model: 'workers-ai/@cf/meta/llama-4-scout-17b-16e-instruct' },
      'text-generator-default': { model: 'ollama/nemotron-3-nano:4b' },
    });
  });

  it('throws on non-JSON input (operator boot fail-loud)', () => {
    expect(() => parseModelClassesEnv('this is not json')).toThrow(
      /KAGENT_AGENT_MODEL_CLASSES_JSON/,
    );
  });

  it('throws on JSON that is not an object (top-level array, string, number)', () => {
    expect(() => parseModelClassesEnv('[]')).toThrow(/KAGENT_AGENT_MODEL_CLASSES_JSON/);
    expect(() => parseModelClassesEnv('"foo"')).toThrow(/KAGENT_AGENT_MODEL_CLASSES_JSON/);
    expect(() => parseModelClassesEnv('42')).toThrow(/KAGENT_AGENT_MODEL_CLASSES_JSON/);
    expect(() => parseModelClassesEnv('null')).toThrow(/KAGENT_AGENT_MODEL_CLASSES_JSON/);
  });

  it('drops entries whose values are neither string nor object; keeps the well-formed ones', () => {
    const raw = JSON.stringify({
      'tool-caller-default': 'workers-ai/@cf/meta/llama-4-scout',
      'broken-num': 42,
      'text-generator-default': 'ollama/nemotron-3-nano:4b',
      'broken-null': null,
      'broken-bool': true,
    });
    expect(parseModelClassesEnv(raw)).toEqual({
      'tool-caller-default': { model: 'workers-ai/@cf/meta/llama-4-scout' },
      'text-generator-default': { model: 'ollama/nemotron-3-nano:4b' },
    });
  });

  it('returns an empty map when JSON object has no parseable entries', () => {
    const raw = JSON.stringify({ 'broken-num': 42, 'broken-null': null });
    expect(parseModelClassesEnv(raw)).toEqual({});
  });

  /* =====================================================================
   * v0.1.9 context-awareness Piece 1 — `contextWindowTokens` per entry.
   *
   * Each entry may now be either:
   *   - a bare string (back-compat: `{ model: <string> }`)
   *   - an object `{ model: string, contextWindowTokens?: number }`
   *
   * Per docs/CONTEXT-AWARENESS.md §4.2: invalid contextWindowTokens
   * (negative, zero, non-integer, non-numeric) are dropped at parse
   * time with a warn-log; the entry is kept without the field. Entries
   * missing a non-empty `model` are dropped entirely.
   * ===================================================================== */

  it('parses object entries with model + contextWindowTokens (v0.1.9 shape)', () => {
    const raw = JSON.stringify({
      'tool-caller-default': {
        model: 'workers-ai/@cf/meta/llama-4-scout-17b-16e-instruct',
        contextWindowTokens: 131072,
      },
      'text-generator-default': {
        model: 'ollama/nemotron-3-nano:4b',
        contextWindowTokens: 8192,
      },
    });
    expect(parseModelClassesEnv(raw)).toEqual({
      'tool-caller-default': {
        model: 'workers-ai/@cf/meta/llama-4-scout-17b-16e-instruct',
        contextWindowTokens: 131072,
      },
      'text-generator-default': {
        model: 'ollama/nemotron-3-nano:4b',
        contextWindowTokens: 8192,
      },
    });
  });

  it('parses object entries with only model (contextWindowTokens omitted)', () => {
    const raw = JSON.stringify({
      'class-a': { model: 'workers-ai/@cf/meta/llama-4-scout-17b-16e-instruct' },
    });
    expect(parseModelClassesEnv(raw)).toEqual({
      'class-a': { model: 'workers-ai/@cf/meta/llama-4-scout-17b-16e-instruct' },
    });
  });

  it('mixes string and object entries in one map', () => {
    const raw = JSON.stringify({
      'class-string': 'workers-ai/@cf/meta/llama-4-scout',
      'class-object': {
        model: 'ollama/nemotron-3-nano:4b',
        contextWindowTokens: 8192,
      },
    });
    expect(parseModelClassesEnv(raw)).toEqual({
      'class-string': { model: 'workers-ai/@cf/meta/llama-4-scout' },
      'class-object': {
        model: 'ollama/nemotron-3-nano:4b',
        contextWindowTokens: 8192,
      },
    });
  });

  it('drops object entries whose model is missing or empty', () => {
    const raw = JSON.stringify({
      'no-model': { contextWindowTokens: 131072 },
      'empty-model': { model: '', contextWindowTokens: 131072 },
      'non-string-model': { model: 42, contextWindowTokens: 131072 },
      'good-class': { model: 'workers-ai/@cf/meta/llama-4-scout' },
    });
    expect(parseModelClassesEnv(raw)).toEqual({
      'good-class': { model: 'workers-ai/@cf/meta/llama-4-scout' },
    });
  });

  it('drops contextWindowTokens but keeps the entry when the value is non-positive', () => {
    const raw = JSON.stringify({
      'class-zero': { model: 'workers-ai/m1', contextWindowTokens: 0 },
      'class-neg': { model: 'workers-ai/m2', contextWindowTokens: -1 },
    });
    expect(parseModelClassesEnv(raw)).toEqual({
      'class-zero': { model: 'workers-ai/m1' },
      'class-neg': { model: 'workers-ai/m2' },
    });
  });

  it('drops contextWindowTokens but keeps the entry when the value is non-integer', () => {
    const raw = JSON.stringify({
      'class-frac': { model: 'workers-ai/m1', contextWindowTokens: 131072.5 },
      'class-str': { model: 'workers-ai/m2', contextWindowTokens: '131072' },
      'class-null': { model: 'workers-ai/m3', contextWindowTokens: null },
    });
    expect(parseModelClassesEnv(raw)).toEqual({
      'class-frac': { model: 'workers-ai/m1' },
      'class-str': { model: 'workers-ai/m2' },
      'class-null': { model: 'workers-ai/m3' },
    });
  });

  it('drops array entries (would otherwise typeof === "object")', () => {
    const raw = JSON.stringify({
      'broken-arr': ['workers-ai/m1'],
      'good-class': { model: 'workers-ai/m2' },
    });
    expect(parseModelClassesEnv(raw)).toEqual({
      'good-class': { model: 'workers-ai/m2' },
    });
  });

  /* =====================================================================
   * NH4 (= NEW-H1 in evidence/audit-rev2/C3.md) — `contextWindowTokens`
   * upper-bound validation. Values above CONTEXT_WINDOW_TOKENS_MAX
   * (2_097_152) silently disable the substrate's context-pressure
   * safety-net cluster-wide because `tokenUtilization.percentage =
   * used / contextWindowTokens` always reports near-zero. Values below
   * CONTEXT_WINDOW_TOKENS_MIN (1000) over-trip the safety-net on every
   * iteration regardless of agent behavior. Both cases drop the field
   * and emit a structured warn-log; the rest of the entry survives so
   * the class remains usable (without context-awareness).
   * ===================================================================== */

  it('drops contextWindowTokens above CONTEXT_WINDOW_TOKENS_MAX with a warn-log (NH4)', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const raw = JSON.stringify({
        'class-overflow': {
          model: 'workers-ai/m1',
          contextWindowTokens: 999_999_999_999,
        },
      });
      expect(parseModelClassesEnv(raw)).toEqual({
        'class-overflow': { model: 'workers-ai/m1' },
      });
      expect(warnSpy).toHaveBeenCalledTimes(1);
      const msg = warnSpy.mock.calls[0]?.[0] as string | undefined;
      expect(msg).toContain('999999999999');
      expect(msg).toContain('above');
      expect(msg).toContain('CONTEXT_WINDOW_TOKENS_MAX');
      expect(msg).toContain('safety-net');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('drops contextWindowTokens at 1.5 billion with a warn-log (NH4)', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const raw = JSON.stringify({
        'class-1_5B': {
          model: 'workers-ai/m1',
          contextWindowTokens: 1_500_000_000,
        },
      });
      expect(parseModelClassesEnv(raw)).toEqual({
        'class-1_5B': { model: 'workers-ai/m1' },
      });
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]?.[0]).toContain('above');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('passes contextWindowTokens at 200_000 (legit Claude 3 Opus window) (NH4)', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const raw = JSON.stringify({
        'claude-opus': {
          model: 'anthropic/claude-3-opus',
          contextWindowTokens: 200_000,
        },
      });
      expect(parseModelClassesEnv(raw)).toEqual({
        'claude-opus': {
          model: 'anthropic/claude-3-opus',
          contextWindowTokens: 200_000,
        },
      });
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('drops contextWindowTokens at 999 (below CONTEXT_WINDOW_TOKENS_MIN) with a below-floor warn-log (NH4)', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const raw = JSON.stringify({
        'class-tiny': { model: 'workers-ai/m1', contextWindowTokens: 999 },
      });
      expect(parseModelClassesEnv(raw)).toEqual({
        'class-tiny': { model: 'workers-ai/m1' },
      });
      expect(warnSpy).toHaveBeenCalledTimes(1);
      const msg = warnSpy.mock.calls[0]?.[0] as string | undefined;
      expect(msg).toContain('999');
      expect(msg).toContain('below');
      expect(msg).toContain('CONTEXT_WINDOW_TOKENS_MIN');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('passes contextWindowTokens at exact upper bound CONTEXT_WINDOW_TOKENS_MAX=2097152 (NH4)', () => {
    const raw = JSON.stringify({
      'class-max': { model: 'workers-ai/m1', contextWindowTokens: 2_097_152 },
    });
    expect(parseModelClassesEnv(raw)).toEqual({
      'class-max': { model: 'workers-ai/m1', contextWindowTokens: 2_097_152 },
    });
  });

  it('passes contextWindowTokens at exact lower bound CONTEXT_WINDOW_TOKENS_MIN=1000 (NH4)', () => {
    const raw = JSON.stringify({
      'class-min': { model: 'workers-ai/m1', contextWindowTokens: 1000 },
    });
    expect(parseModelClassesEnv(raw)).toEqual({
      'class-min': { model: 'workers-ai/m1', contextWindowTokens: 1000 },
    });
  });

  it('preserves rest of entry when contextWindowTokens is rejected (NH4)', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const raw = JSON.stringify({
        'class-ok': {
          model: 'workers-ai/m1',
          contextWindowTokens: 131072,
        },
        'class-overflow': {
          model: 'workers-ai/m2',
          contextWindowTokens: 999_999_999_999,
        },
      });
      // Rest of entry survives; only the field is dropped — the class
      // remains usable but without context-awareness.
      expect(parseModelClassesEnv(raw)).toEqual({
        'class-ok': {
          model: 'workers-ai/m1',
          contextWindowTokens: 131072,
        },
        'class-overflow': { model: 'workers-ai/m2' },
      });
    } finally {
      warnSpy.mockRestore();
    }
  });
});

/* =====================================================================
 * M4 — IdempotencyCache seeded from informer first-sync
 * ===================================================================== */

describe('seedIdempotencyCacheFromInformer (M4)', () => {
  function makeCompletedTask(opts: {
    name: string;
    uid: string;
    idempotencyKey?: string;
    targetAgent?: string;
    outputs?: { name: string; ref: string }[];
  }): AgentTask {
    return {
      apiVersion: 'kagent.knuteson.io/v1alpha1',
      kind: 'AgentTask',
      metadata: { name: opts.name, namespace: 'default', uid: opts.uid },
      spec: {
        ...(opts.targetAgent !== undefined && { targetAgent: opts.targetAgent }),
        ...(opts.idempotencyKey !== undefined && { idempotencyKey: opts.idempotencyKey }),
        payload: { topic: 'k3s' },
      },
      status: {
        phase: 'Completed',
        outputs: opts.outputs ?? [],
      },
    } as unknown as AgentTask;
  }

  it('seeds Completed tasks with idempotencyKey + targetAgent', () => {
    const cache = new IdempotencyCache();
    const tasks = [
      makeCompletedTask({
        name: 't-completed-keyed',
        uid: 'u1',
        idempotencyKey: 'idem-1',
        targetAgent: 'researcher',
        outputs: [{ name: 'summary', ref: 'cas://abcd' }],
      }),
    ];
    const stats = seedIdempotencyCacheFromInformer(cache, tasks);
    expect(stats.seeded).toBe(1);
    expect(stats.skipped).toBe(0);
    expect(cache.size()).toBe(1);
  });

  it('skips Completed tasks without idempotencyKey', () => {
    const cache = new IdempotencyCache();
    const tasks = [makeCompletedTask({ name: 't', uid: 'u', targetAgent: 'r' })];
    const stats = seedIdempotencyCacheFromInformer(cache, tasks);
    expect(stats.seeded).toBe(0);
    expect(stats.skipped).toBe(1);
  });

  it('skips capability-only tasks (no targetAgent on spec)', () => {
    const cache = new IdempotencyCache();
    const tasks = [makeCompletedTask({ name: 't-cap', uid: 'u-cap', idempotencyKey: 'k1' })];
    const stats = seedIdempotencyCacheFromInformer(cache, tasks);
    expect(stats.seeded).toBe(0);
    expect(stats.skipped).toBe(1);
  });

  it('skips non-Completed phases', () => {
    const cache = new IdempotencyCache();
    const pending = makeCompletedTask({
      name: 't-pending',
      uid: 'u-pending',
      idempotencyKey: 'k1',
      targetAgent: 'r',
    });
    (pending.status as { phase?: string }).phase = 'Pending';
    const stats = seedIdempotencyCacheFromInformer(cache, [pending]);
    expect(stats.seeded).toBe(0);
    expect(stats.skipped).toBe(1);
  });

  it('idempotent: re-seeding the same first-sync snapshot does not clobber live entries', () => {
    const cache = new IdempotencyCache();
    const t = makeCompletedTask({
      name: 't',
      uid: 'u-original',
      idempotencyKey: 'k1',
      targetAgent: 'r',
      outputs: [{ name: 'orig', ref: 'cas://orig' }],
    });
    const first = seedIdempotencyCacheFromInformer(cache, [t]);
    expect(first.seeded).toBe(1);
    // Simulate live activity: update the entry via the regular path.
    cache.recordOutputs({ namespace: 'default', agentName: 'r', idempotencyKey: 'k1' }, [
      { name: 'live', ref: 'cas://live' },
    ]);
    const second = seedIdempotencyCacheFromInformer(cache, [t]);
    expect(second.seeded).toBe(0);
    // The live `recordOutputs` value is preserved.
  });
});

describe('parseSecurityContextEnv — audit-rev2 L5 fail-closed', () => {
  it('parses a valid JSON object successfully (and threads it onto extraEnv-bearing options)', () => {
    process.env.KAGENT_AGENT_POD_SECURITY_CONTEXT = JSON.stringify({
      runAsNonRoot: true,
      runAsUser: 1000,
    });
    // No throw → success path. The exact field shape isn't asserted
    // here (other tests cover the BuildJobSpecOptions plumbing); we
    // just need to confirm valid JSON does not fail-closed.
    expect(() => buildJobSpecOptionsFromEnv()).not.toThrow();
  });

  it('THROWS on malformed JSON (security-relevant config must fail-closed, not silently fall back)', () => {
    process.env.KAGENT_AGENT_POD_SECURITY_CONTEXT = '{not valid json';
    expect(() => buildJobSpecOptionsFromEnv()).toThrow(/malformed JSON/);
  });

  it('THROWS when the JSON is not an object (e.g. a string literal)', () => {
    process.env.KAGENT_AGENT_POD_SECURITY_CONTEXT = '"runAsRoot"';
    expect(() => buildJobSpecOptionsFromEnv()).toThrow(/not a JSON object/);
  });

  it('THROWS when the JSON is an array (not an object)', () => {
    process.env.KAGENT_AGENT_POD_SECURITY_CONTEXT = '[]';
    expect(() => buildJobSpecOptionsFromEnv()).toThrow(/not a JSON object/);
  });

  it('THROWS on null (parseSecurityContextEnv treats null as invalid)', () => {
    process.env.KAGENT_AGENT_POD_SECURITY_CONTEXT = 'null';
    expect(() => buildJobSpecOptionsFromEnv()).toThrow(/not a JSON object/);
  });

  it('returns success when env is unset (returns undefined for callers, no throw)', () => {
    // Both vars unset (cleaned in beforeEach). Build should succeed.
    expect(() => buildJobSpecOptionsFromEnv()).not.toThrow();
  });

  it('THROWS on malformed CONTAINER security context too', () => {
    process.env.KAGENT_AGENT_POD_CONTAINER_SECURITY_CONTEXT = '{[}';
    expect(() => buildJobSpecOptionsFromEnv()).toThrow(/malformed JSON/);
  });
});

describe('buildJobSpecOptionsFromEnv — spawned agent-pod placement', () => {
  it('parses KAGENT_AGENT_POD_NODE_SELECTOR_JSON into BuildJobSpecOptions.nodeSelector', () => {
    process.env.KAGENT_AGENT_POD_NODE_SELECTOR_JSON = JSON.stringify({
      'node-type': 'compute-worker',
    });

    const opts = buildJobSpecOptionsFromEnv();

    expect(opts.nodeSelector).toEqual({ 'node-type': 'compute-worker' });
  });

  it('parses KAGENT_AGENT_POD_RESOURCES_JSON into BuildJobSpecOptions.resources and ignores malformed JSON', () => {
    process.env.KAGENT_AGENT_POD_RESOURCES_JSON = JSON.stringify({
      requests: { cpu: '500m', memory: '1Gi' },
      limits: { cpu: '4000m', memory: '4Gi' },
    });
    expect(buildJobSpecOptionsFromEnv().resources).toEqual({
      requests: { cpu: '500m', memory: '1Gi' },
      limits: { cpu: '4000m', memory: '4Gi' },
    });

    process.env.KAGENT_AGENT_POD_RESOURCES_JSON = 'not-json';
    expect(buildJobSpecOptionsFromEnv().resources).toBeUndefined();
  });
});

describe('BoundedSeenSet — audit-rev2 L6 LRU-shaped IdempotencyCache', () => {
  it('rejects a non-positive cap at construction', () => {
    expect(() => new BoundedSeenSet(0)).toThrow(/positive integer/);
    expect(() => new BoundedSeenSet(-1)).toThrow(/positive integer/);
    expect(() => new BoundedSeenSet(3.5)).toThrow(/positive integer/);
    expect(() => new BoundedSeenSet(Number.NaN)).toThrow(/positive integer/);
  });

  it('reports membership via has() after add()', () => {
    const s = new BoundedSeenSet(3);
    s.add('a');
    s.add('b');
    expect(s.has('a')).toBe(true);
    expect(s.has('b')).toBe(true);
    expect(s.has('c')).toBe(false);
  });

  it('add() is idempotent (same key twice does not double the size)', () => {
    const s = new BoundedSeenSet(3);
    s.add('a');
    s.add('a');
    expect(s.size).toBe(1);
  });

  it('evicts oldest entry FIFO when cap is exceeded (NOT clear-on-cliff)', () => {
    const s = new BoundedSeenSet(3);
    s.add('a');
    s.add('b');
    s.add('c');
    expect(s.size).toBe(3);
    expect(s.has('a')).toBe(true);
    s.add('d');
    expect(s.size).toBe(3);
    // FIFO: 'a' is the oldest, must be evicted; 'b','c','d' remain.
    expect(s.has('a')).toBe(false);
    expect(s.has('b')).toBe(true);
    expect(s.has('c')).toBe(true);
    expect(s.has('d')).toBe(true);
  });

  it('preserves dedupe across the cap boundary (regression for the clear-on-cliff bug)', () => {
    // Pre-fix behavior: at size > N, clear() drops EVERY entry, so the
    // next informer scan would re-record every Completed task. With
    // FIFO eviction, only the oldest entry is dropped — recent
    // history survives.
    const s = new BoundedSeenSet(2);
    s.add('older');
    s.add('recent');
    s.add('newest'); // evicts 'older'
    expect(s.has('recent')).toBe(true);
    expect(s.has('newest')).toBe(true);
    expect(s.has('older')).toBe(false);
  });

  it('cap=1 degenerate case keeps only the newest entry', () => {
    const s = new BoundedSeenSet(1);
    s.add('a');
    s.add('b');
    expect(s.size).toBe(1);
    expect(s.has('a')).toBe(false);
    expect(s.has('b')).toBe(true);
  });
});
