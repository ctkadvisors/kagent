/**
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Chris Knuteson
 */

/**
 * Operator entrypoint — boots a KubeConfig, opens an informer on
 * AgentTask, and routes events into the reconcile loop.
 *
 * Run via `pnpm --filter @kagent/operator start` (uses tsx). In-cluster
 * boot loads via service-account mount; out-of-cluster falls back to
 * KUBECONFIG / ~/.kube/config.
 */

import {
  AppsV1Api,
  CoreV1Api,
  type CoreV1Event,
  type CustomObjectsApi,
  type Informer,
  type KubernetesListObject,
  type ObjectCache,
  type V1Job,
  type V1JobList,
  type V1Pod,
  type V1PodSecurityContext,
  type V1SecurityContext,
  makeInformer,
} from '@kubernetes/client-node';
import {
  AuditPublisher,
  CAPABILITY_MINTED,
  INFRA_FAULT_OBSERVED,
  KEYROTATION_CAP_MINTED_WITH_TTL,
  PARENT_CHILDREN_AGGREGATED,
  SUPERVISION_APPLIED,
  SUPERVISION_RESTART_LIMIT_EXCEEDED,
  TASK_ADMITTED,
  VERIFIER_COMPLETED,
  VERIFIER_FAILED,
  VERIFIER_STARTED,
  WORKFLOW_COMPLETED,
  WORKFLOW_EVENT_SUBSCRIPTION_PENDING,
  WORKFLOW_FAILED,
  WORKFLOW_STARTED,
  WORKFLOW_STEP_COMPLETED,
  makeEvent,
} from '@kagent/audit-events';
import { buildEventDispatcher, type EventDispatcher, type EventSubscription } from '@kagent/events';
import {
  resolveCapTtlPolicy,
  resolveSvidRotationPolicy,
  scheduleGatewayRotation,
  type CapTtlPolicy,
} from '@kagent/keyrotation-controller';
import { connect, headers as natsHeaders, type NatsConnection } from 'nats';

import {
  buildAdmissionReconciler,
  unsuspendJobApi,
  type AdmissionReconciler,
  type CanUnsuspendJobResult,
  type EmitTaskAdmittedFn,
} from './admission.js';
import { decideBlackboardAction } from './blackboard-router.js';
import { StubCapabilityRegistry, type CapabilityRegistry } from './capability-registry.js';
import * as casGc from './cas-gc.js';
import * as taskGc from './task-gc.js';
import {
  API_GROUP,
  API_VERSION,
  TENANT_LABEL,
  isAgent,
  isModelEndpoint,
  type Agent,
  type AgentTask,
  type ModelEndpoint,
} from './crds/index.js';
import { buildKubernetesChannelControllerStore } from './channel-controller.js';
import { startChannelGatewayServer } from './channel-gateway.js';
import { StubDispatcher, type Dispatcher } from './dispatcher.js';
import { detectJobFailure, detectPodFailure } from './failure-detector.js';
import {
  jobNameForTask,
  parseAgentPodResourcesEnv,
  type BuildJobSpecOptions,
  type EnvVarSpec,
} from './job-spec.js';
import type { ModelClassEntry, ModelClassMap } from './model-class-resolver.js';
import { createJobPodInformer, parentTaskRef } from './job-watch.js';
import { loadKubeConfig, makeBatchApi, makeCustomObjectsApi, mergePatchOptions } from './k8s.js';
import { NatsDispatcher } from './nats-dispatcher.js';
import {
  markAgentTaskFailedFromExternal,
  reconcileAgentTask,
  reconcileParentFromChildEvent,
  type ReconcileDeps,
} from './reconcile.js';
import {
  routeFailureForSupervision,
  type SupervisionAppliedFields,
  type SupervisionAuditHooks,
  type SupervisionRestartLimitExceededFields,
  type SupervisionRouterDeps,
  type InfraFaultFields,
} from './supervision-router.js';
import {
  createInformerHealth,
  startSubstrateHealthServer,
  type InformerHealth,
} from './substrate-health.js';
import { deriveIdempotencyKey, hashTaskInputs, IdempotencyCache } from './task-admission.js';
import { PARENT_TASK_UID_LABEL, parentTaskRefFromChild } from './task-graph.js';
import { startTemplateServer } from './template-server.js';
import {
  buildVerifierReconciler,
  isVerifierJob,
  type FetchPromptFn,
  type VerifierAuditHooks,
  type VerifierReconciler,
} from './verifier.js';
import { loadFromEnv as loadCapCa } from './cap-ca.js';
import {
  buildEventTriggerAgentTaskCreator,
  buildNatsPullConsumerFactory,
  provisionEventsStream,
  type JetStreamClientLike,
  type JetStreamManagerLike,
  type StreamApiLike,
} from './events-bootstrap.js';
import { buildTriggersBootstrap, type TriggersBootstrapHandle } from './triggers-bootstrap.js';
import type { AgentTaskHandler, AgentTaskInformerWithCache } from './watch.js';
import { createAgentTaskInformer } from './watch.js';
import { superviseInformer } from './informer-restart.js';

/**
 * Push a "sensitive env" entry into the spawned-Job's `extraEnv`
 * array, preferring a `valueFrom.secretKeyRef` when the chart provided
 * the secret coordinates as side env vars
 * (`<sourceVar>_SECRET_NAME` + `<sourceVar>_SECRET_KEY`), and
 * falling back to the resolved plaintext only when those hints are
 * absent.
 *
 * v0.1.8 secret-hygiene contract (see WAVES.md §2.1, brief §1):
 *   - When both hints are present + non-empty, emit secretKeyRef and
 *     IGNORE the resolved plaintext (the chart's deployment template
 *     also injects the resolved env via valueFrom.secretKeyRef on the
 *     operator pod, but the operator never copies the plaintext into
 *     a spawned Job's etcd object).
 *   - When only the resolved plaintext is set (no hints), emit a
 *     deprecated plaintext entry; NOTES.txt prints a loud warning
 *     listing the affected sensitive name on `helm install / upgrade`.
 *   - When nothing is set, emit nothing.
 *
 * Why side env vars rather than a single JSON-encoded hint blob: it
 * keeps the chart's deployment template trivially auditable
 * (one secretKeyRef + two literal envs per sensitive name) and lets
 * `kubectl get deploy <operator> -o yaml` show the secret coordinates
 * verbatim.
 *
 * @param extraEnv  destination array (mutated)
 * @param targetName  name of the env var on the SPAWNED Job
 * @param resolvedValue  the value of `process.env[sourceVar]` (the
 *   plaintext K8s injected when the chart used the deprecated
 *   `value:` path; ignored when secret hints are present)
 * @param secretName  the value of `process.env[sourceVar + "_SECRET_NAME"]`
 * @param secretKey   the value of `process.env[sourceVar + "_SECRET_KEY"]`
 */
function pushSensitiveEnv(
  extraEnv: EnvVarSpec[],
  targetName: string,
  resolvedValue: string | undefined,
  secretName: string | undefined,
  secretKey: string | undefined,
): void {
  if (
    typeof secretName === 'string' &&
    secretName.length > 0 &&
    typeof secretKey === 'string' &&
    secretKey.length > 0
  ) {
    extraEnv.push({
      name: targetName,
      valueFrom: { secretKeyRef: { name: secretName, key: secretKey } },
    });
    return;
  }
  if (typeof resolvedValue === 'string' && resolvedValue.length > 0) {
    extraEnv.push({ name: targetName, value: resolvedValue });
  }
}

/**
 * Phase-2 modelClass — parse the operator's
 * `KAGENT_AGENT_MODEL_CLASSES_JSON` env into a {@link ModelClassMap}.
 *
 * Sourced from Helm `agent.modelClasses` (chart's deployment.yaml
 * projects the YAML map into the env via `toJson | quote`). Called
 * once at operator boot — the parsed map is then threaded through
 * every reconcile via `BuildJobSpecOptions.modelClassMap`.
 *
 * Contract per docs/MODEL-ROUTING.md §4 + docs/CONTEXT-AWARENESS.md §4.2:
 *   - Empty / unset → `{}` (chart default; legacy Agents with literal
 *     `spec.model` resolve via the override path).
 *   - Non-JSON OR top-level-non-object → throw. The operator's main()
 *     catches at boot and exits non-zero; the deployment CrashLoops so
 *     the misconfiguration is impossible to miss.
 *
 * Per-entry shape (back-compat + v0.1.9 extension):
 *   - `string` → normalized to `{ model: <string> }`. Pre-v0.1.9 chart
 *     wire format; preserved so existing overlays don't have to be
 *     migrated in lockstep with the operator image bump.
 *   - `{ model: <string>, contextWindowTokens?: <positive integer> }` →
 *     v0.1.9 shape. `model` MUST be a non-empty string; entries that
 *     fail this are dropped with a warn-log.
 *     `contextWindowTokens` is optional; when present it MUST be a
 *     positive integer (Number.isInteger AND > 0) within
 *     `[CONTEXT_WINDOW_TOKENS_MIN, CONTEXT_WINDOW_TOKENS_MAX]` =
 *     `[1000, 2_097_152]` (covers GPT-3.5's 4K floor down to a 1K test
 *     slack, up to a hypothetical 2M ceiling). Out-of-range values
 *     would silently disable the substrate's safety-net cluster-wide
 *     because `tokenUtilization.percentage = used / contextWindowTokens`
 *     would always report near-zero for the upper-bound case (NH4 in
 *     evidence/audit-rev2/C3.md = NEW-H1). Otherwise the entry is kept
 *     but the field is dropped with a warn-log (graceful degradation —
 *     chart bug shouldn't take a class out of service).
 *   - Anything else (number, null, array, object missing `model`) →
 *     dropped entry with a warn-log (partial-working chart preserves
 *     the operational surface for the entries that are correct; bad
 *     entries surface in the audit trail).
 *
 * Exported for the unit-test suite (`main.test.ts`); production code
 * paths consult it through `buildJobSpecOptionsFromEnv()`.
 */
/**
 * Lower bound on `contextWindowTokens` (inclusive). Below this the
 * downstream agent-loop arithmetic (`used / contextWindowTokens`)
 * either over-trips the safety-net or — if a class entry is mistyped
 * to a tiny number — instantly fires the safety-net on the FIRST
 * iteration regardless of what the agent did, which looks like a
 * cluster-wide DoS shaped like the upper-bound case but inverted.
 *
 * 1000 covers GPT-3.5's 4K floor with slack for testing (some test
 * fixtures use a few hundred tokens to provoke 95% utilization
 * deterministically — those fixtures don't go through this env path).
 *
 * NH4 in evidence/audit-rev2/C3.md (= NEW-H1).
 */
export const CONTEXT_WINDOW_TOKENS_MIN = 1000;

/**
 * Upper bound on `contextWindowTokens` (inclusive). Above this the
 * tokenUtilization percentage always reports near-zero, silently
 * disabling the substrate's 95% safety-net AND the
 * `context_pressure_ignored` detector cluster-wide. A cluster operator
 * who fat-fingers `contextWindowTokens: 999_999_999_999` (or any
 * value beyond what any current production model offers) gets no
 * runtime signal that the safety-net has been disabled.
 *
 * 2_097_152 (2^21) covers a hypothetical 2M-token ceiling — already
 * larger than any production model as of 2026-05-07 (Gemini 1.5 Pro
 * is 1M, Claude 3 Opus is 200K, GPT-4o is 128K). Values that exceed
 * this are dropped with a structured warn-log; the rest of the entry
 * (the `model` field) survives so the class remains usable, just
 * without context-awareness.
 *
 * NH4 in evidence/audit-rev2/C3.md (= NEW-H1).
 */
export const CONTEXT_WINDOW_TOKENS_MAX = 2_097_152;

export function parseModelClassesEnv(raw: string | undefined): ModelClassMap {
  if (typeof raw !== 'string' || raw.length === 0) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `KAGENT_AGENT_MODEL_CLASSES_JSON is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(
      `KAGENT_AGENT_MODEL_CLASSES_JSON must decode to a JSON object (got ${parsed === null ? 'null' : Array.isArray(parsed) ? 'array' : typeof parsed})`,
    );
  }

  const out: Record<string, ModelClassEntry> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    // Back-compat: bare-string entry → normalize to { model: <string> }.
    if (typeof v === 'string') {
      out[k] = { model: v };
      continue;
    }
    // v0.1.9: object entry with at least a `model` string.
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      const obj = v as Record<string, unknown>;
      const model = obj.model;
      if (typeof model !== 'string' || model.length === 0) {
        console.warn(
          `[kagent-operator] KAGENT_AGENT_MODEL_CLASSES_JSON entry "${k}" has missing/non-string "model"; dropping`,
        );
        continue;
      }
      const rawWindow = obj.contextWindowTokens;
      let contextWindowTokens: number | undefined;
      if (rawWindow !== undefined) {
        if (
          typeof rawWindow === 'number' &&
          Number.isFinite(rawWindow) &&
          Number.isInteger(rawWindow) &&
          rawWindow >= CONTEXT_WINDOW_TOKENS_MIN &&
          rawWindow <= CONTEXT_WINDOW_TOKENS_MAX
        ) {
          contextWindowTokens = rawWindow;
        } else if (
          typeof rawWindow === 'number' &&
          Number.isFinite(rawWindow) &&
          Number.isInteger(rawWindow) &&
          rawWindow > CONTEXT_WINDOW_TOKENS_MAX
        ) {
          // NH4 (= NEW-H1 in evidence/audit-rev2/C3.md): the upper-bound
          // case is the silent-disable trapdoor. Distinguish in the log
          // so an operator scanning logs sees the specific reason rather
          // than the generic "expected positive integer" message — the
          // misconfig shape is materially different (typo vs. unit error
          // vs. pasted-in-wrong-value).
          console.warn(
            `[kagent-operator] KAGENT_AGENT_MODEL_CLASSES_JSON entry "${k}" has contextWindowTokens=${rawWindow} above CONTEXT_WINDOW_TOKENS_MAX=${CONTEXT_WINDOW_TOKENS_MAX} — values this large silently disable the substrate's context-pressure safety-net (used/contextWindowTokens always near zero); keeping entry without context window`,
          );
        } else if (
          typeof rawWindow === 'number' &&
          Number.isFinite(rawWindow) &&
          Number.isInteger(rawWindow) &&
          rawWindow > 0 &&
          rawWindow < CONTEXT_WINDOW_TOKENS_MIN
        ) {
          console.warn(
            `[kagent-operator] KAGENT_AGENT_MODEL_CLASSES_JSON entry "${k}" has contextWindowTokens=${rawWindow} below CONTEXT_WINDOW_TOKENS_MIN=${CONTEXT_WINDOW_TOKENS_MIN} — values this small over-trip the safety-net regardless of agent behavior; keeping entry without context window`,
          );
        } else {
          console.warn(
            `[kagent-operator] KAGENT_AGENT_MODEL_CLASSES_JSON entry "${k}" has invalid contextWindowTokens (${rawWindow === null ? 'null' : typeof rawWindow === 'number' ? String(rawWindow) : typeof rawWindow}); expected positive integer in [${CONTEXT_WINDOW_TOKENS_MIN}, ${CONTEXT_WINDOW_TOKENS_MAX}] — keeping entry without context window`,
          );
        }
      }
      out[k] = contextWindowTokens !== undefined ? { model, contextWindowTokens } : { model };
      continue;
    }
    console.warn(
      `[kagent-operator] KAGENT_AGENT_MODEL_CLASSES_JSON entry "${k}" has non-string non-object value (${v === null ? 'null' : typeof v}); dropping`,
    );
  }
  return out;
}

/**
 * Build the BuildJobSpecOptions the reconcile loop hands to job-spec
 * for every Pod it materializes. Reads operator env vars; everything
 * is optional. Helm values plumb through here.
 */
export function buildJobSpecOptionsFromEnv(): BuildJobSpecOptions {
  const env = process.env;
  const extraEnv: EnvVarSpec[] = [];
  // LLM endpoint resolution. When the operator was started with
  // KAGENT_LLM_GATEWAY_BASE_URL (chart's llmGateway.enabled=true), we
  // route spawned agent-pods through the gateway by overriding their
  // KAGENT_LITELLM_BASE_URL with the gateway service URL. The gateway
  // owns FIFO request admission against its live AIMD capacity. The
  // operator retains workflow controls without holding inference
  // permits across tool work.
  const gatewayUrl = env.KAGENT_LLM_GATEWAY_BASE_URL;
  const gatewayApiKey = env.KAGENT_LLM_GATEWAY_API_KEY;
  const gatewayActive = typeof gatewayUrl === 'string' && gatewayUrl.length > 0;
  const effectiveLlmUrl = gatewayActive ? gatewayUrl : env.KAGENT_AGENT_POD_LITELLM_BASE_URL;
  // For the API key we resolve BOTH the resolved plaintext AND the
  // secret-ref hints from whichever source is active (gateway vs.
  // direct LiteLLM). pushSensitiveEnv() prefers the secret-ref shape
  // — the chart-side deployment template renders both
  // `<NAME>_SECRET_NAME` and `<NAME>_SECRET_KEY` alongside the
  // resolved env so we never have to crack open the Secret here.
  const effectiveLlmKey = gatewayActive ? gatewayApiKey : env.KAGENT_AGENT_POD_LITELLM_API_KEY;
  const effectiveLlmKeySecretName = gatewayActive
    ? env.KAGENT_LLM_GATEWAY_API_KEY_SECRET_NAME
    : env.KAGENT_AGENT_POD_LITELLM_API_KEY_SECRET_NAME;
  const effectiveLlmKeySecretKey = gatewayActive
    ? env.KAGENT_LLM_GATEWAY_API_KEY_SECRET_KEY
    : env.KAGENT_AGENT_POD_LITELLM_API_KEY_SECRET_KEY;
  if (typeof effectiveLlmUrl === 'string' && effectiveLlmUrl.length > 0) {
    extraEnv.push({
      name: 'KAGENT_LITELLM_BASE_URL',
      value: effectiveLlmUrl,
    });
  }
  pushSensitiveEnv(
    extraEnv,
    'KAGENT_LITELLM_API_KEY',
    effectiveLlmKey,
    effectiveLlmKeySecretName,
    effectiveLlmKeySecretKey,
  );
  // Local AgentCore-compatible tool runtime gateway. Helm projects the
  // in-cluster gateway URL onto the operator as
  // KAGENT_AGENT_POD_TOOL_GATEWAY_URL; spawned agent-pods read the
  // shorter KAGENT_TOOL_GATEWAY_URL when resolving browser.* and
  // code_interpreter.* tools.
  if (
    typeof env.KAGENT_AGENT_POD_TOOL_GATEWAY_URL === 'string' &&
    env.KAGENT_AGENT_POD_TOOL_GATEWAY_URL.length > 0
  ) {
    extraEnv.push({
      name: 'KAGENT_TOOL_GATEWAY_URL',
      value: env.KAGENT_AGENT_POD_TOOL_GATEWAY_URL,
    });
  }
  if (
    typeof env.KAGENT_AGENT_POD_OTLP_ENDPOINT === 'string' &&
    env.KAGENT_AGENT_POD_OTLP_ENDPOINT.length > 0
  ) {
    extraEnv.push({
      name: 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
      value: env.KAGENT_AGENT_POD_OTLP_ENDPOINT,
    });
  }
  // OTEL OTLP headers — typically carry a Bearer token. Same secret-
  // ref preference as the LiteLLM API key: chart-side deployment
  // exposes `_SECRET_NAME` + `_SECRET_KEY` hints when the values came
  // from a Secret, and the operator forwards the secretKeyRef
  // verbatim. Falls back to the resolved plaintext for installs that
  // haven't migrated.
  pushSensitiveEnv(
    extraEnv,
    'OTEL_EXPORTER_OTLP_HEADERS',
    env.KAGENT_AGENT_POD_OTLP_HEADERS,
    env.KAGENT_AGENT_POD_OTLP_HEADERS_SECRET_NAME,
    env.KAGENT_AGENT_POD_OTLP_HEADERS_SECRET_KEY,
  );
  // Trace content-capture mode — controls whether OtelTraceSink ships
  // input messages / output content / tool args+results as Langfuse
  // observation bodies. `none|preview|full`; default `preview`. Operator
  // env is `KAGENT_AGENT_POD_TRACE_CONTENT_MODE` (Helm-set); forwarded
  // into the agent-pod as `KAGENT_TRACE_CONTENT_MODE`. `artifact-ref`
  // is reserved (depends on the Phase 5 P3 artifact writer); the
  // agent-pod's env parser rejects it explicitly.
  if (
    typeof env.KAGENT_AGENT_POD_TRACE_CONTENT_MODE === 'string' &&
    env.KAGENT_AGENT_POD_TRACE_CONTENT_MODE.length > 0
  ) {
    extraEnv.push({
      name: 'KAGENT_TRACE_CONTENT_MODE',
      value: env.KAGENT_AGENT_POD_TRACE_CONTENT_MODE,
    });
  }
  // Built-in tool HTTP allowlist — Helm's chart values
  // `agentPod.builtinTools.httpAllowDomains` are comma-joined into
  // KAGENT_AGENT_POD_HTTP_ALLOW_DOMAINS on the operator's own
  // deployment; we forward it verbatim into spawned Jobs as
  // KAGENT_BUILTIN_TOOLS_HTTP_ALLOW_DOMAINS, which is what
  // packages/agent-pod/src/builtin-tools.ts reads (default-deny when
  // unset/empty). Renaming on the way through keeps the env-var
  // surface stable for the agent-pod and lets operator-side knobs
  // grow a `KAGENT_AGENT_POD_*` prefix consistently.
  if (
    typeof env.KAGENT_AGENT_POD_HTTP_ALLOW_DOMAINS === 'string' &&
    env.KAGENT_AGENT_POD_HTTP_ALLOW_DOMAINS.length > 0
  ) {
    extraEnv.push({
      name: 'KAGENT_BUILTIN_TOOLS_HTTP_ALLOW_DOMAINS',
      value: env.KAGENT_AGENT_POD_HTTP_ALLOW_DOMAINS,
    });
  }
  // WS-K — substrate kill switch for the spawn_child_task tool. Helm's
  // `agentPod.spawnChild.enabled` flips KAGENT_AGENT_POD_SPAWN_CHILD_ENABLED
  // on the operator deployment; the operator forwards it into spawned
  // Jobs as KAGENT_SPAWN_CHILD_ENABLED. The agent-pod treats only the
  // exact literal "true" as on (default off so an install where the
  // value isn't deliberately set stays free of the substrate write tool).
  if (env.KAGENT_AGENT_POD_SPAWN_CHILD_ENABLED === 'true') {
    extraEnv.push({
      name: 'KAGENT_SPAWN_CHILD_ENABLED',
      value: 'true',
    });
  }
  // v0.1.9 — cluster-level depth cap for the spawn_child_task tool.
  // Helm value `agentPod.maxDepth` (default 4) sets
  // `KAGENT_AGENT_POD_MAX_DEPTH` on the operator deployment; we
  // forward it verbatim into spawned Jobs so the in-pod
  // `defineSpawnChildTask` guardrail and the operator-side admission
  // path read the same source of truth. When unset, the agent-pod's
  // own DEFAULT_AGENT_POD_MAX_DEPTH (=4) applies.
  if (
    typeof env.KAGENT_AGENT_POD_MAX_DEPTH === 'string' &&
    env.KAGENT_AGENT_POD_MAX_DEPTH.length > 0
  ) {
    extraEnv.push({
      name: 'KAGENT_AGENT_POD_MAX_DEPTH',
      value: env.KAGENT_AGENT_POD_MAX_DEPTH,
    });
  }
  // v0.1.6 — Langfuse-managed prompt fetcher plumbing. Forwarded into
  // spawned agent-pods only when the operator chart's
  // `langfuse.enabled=true` set the corresponding KAGENT_AGENT_POD_*
  // env on the operator deployment. Renamed on the way through (same
  // pattern as KAGENT_AGENT_POD_LITELLM_BASE_URL → KAGENT_LITELLM_BASE_URL).
  if (
    typeof env.KAGENT_AGENT_POD_LANGFUSE_HOST === 'string' &&
    env.KAGENT_AGENT_POD_LANGFUSE_HOST.length > 0
  ) {
    extraEnv.push({
      name: 'KAGENT_LANGFUSE_HOST',
      value: env.KAGENT_AGENT_POD_LANGFUSE_HOST,
    });
    // Public + secret Langfuse keys — both are sensitive (the public
    // key alone authorizes ingestion writes, so it's "less secret" but
    // still a credential). Both go through pushSensitiveEnv so the
    // rendered Job spec carries the secretKeyRef shape under the
    // chart's preferred path.
    pushSensitiveEnv(
      extraEnv,
      'KAGENT_LANGFUSE_PUBLIC_KEY',
      env.KAGENT_AGENT_POD_LANGFUSE_PUBLIC_KEY,
      env.KAGENT_AGENT_POD_LANGFUSE_PUBLIC_KEY_SECRET_NAME,
      env.KAGENT_AGENT_POD_LANGFUSE_PUBLIC_KEY_SECRET_KEY,
    );
    pushSensitiveEnv(
      extraEnv,
      'KAGENT_LANGFUSE_SECRET_KEY',
      env.KAGENT_AGENT_POD_LANGFUSE_SECRET_KEY,
      env.KAGENT_AGENT_POD_LANGFUSE_SECRET_KEY_SECRET_NAME,
      env.KAGENT_AGENT_POD_LANGFUSE_SECRET_KEY_SECRET_KEY,
    );
  }
  // === Wave 3 — Identity ===
  // SVID-mTLS plumbing forwarded into spawned agent-pods.
  if (env.KAGENT_AGENT_POD_LITELLM_USE_SVID === 'true') {
    extraEnv.push({
      name: 'KAGENT_LITELLM_USE_SVID',
      value: 'true',
    });
    if (
      typeof env.KAGENT_AGENT_POD_SPIRE_SOCKET_PATH === 'string' &&
      env.KAGENT_AGENT_POD_SPIRE_SOCKET_PATH.length > 0
    ) {
      extraEnv.push({
        name: 'KAGENT_SPIRE_SOCKET_PATH',
        value: env.KAGENT_AGENT_POD_SPIRE_SOCKET_PATH,
      });
    }
  }

  // === Wave 3 — Events ===
  // Forward `KAGENT_EVENTS_NATS_URL` into spawned agent-pod Jobs so
  // the in-pod `publish_event` tool has a NATS endpoint to emit on.
  if (env.KAGENT_EVENTS_ENABLED === 'true') {
    if (typeof env.KAGENT_EVENTS_NATS_URL === 'string' && env.KAGENT_EVENTS_NATS_URL.length > 0) {
      extraEnv.push({
        name: 'KAGENT_EVENTS_NATS_URL',
        value: env.KAGENT_EVENTS_NATS_URL,
      });
    }
  }
  // === Wave 0 / Wave 2 — Audit ===
  // Forward the audit stream endpoint into spawned agent-pods so
  // substrate tools can emit their own accepted-claim events
  // (`capability.used`) without routing through operator state.
  if (typeof env.KAGENT_AUDIT_NATS_URL === 'string' && env.KAGENT_AUDIT_NATS_URL.length > 0) {
    extraEnv.push({
      name: 'KAGENT_AUDIT_NATS_URL',
      value: env.KAGENT_AUDIT_NATS_URL,
    });
  }
  // Audit C2.1 BLOCKER #1 — capability mount required-by-default.
  // Helm value `agentPod.capability.allowMissing` (default `false`) is
  // projected as KAGENT_CAPABILITY_ALLOW_MISSING on the operator and
  // forwarded verbatim onto every spawned agent-pod's env. The agent-
  // pod's `loadCapabilityOptional` reads this exact name. Default
  // posture is loud-fail when the chart's per-task cap-Secret mount is
  // missing; explicit "true" is the documented opt-out (NOT for
  // production use) and surfaces a runtime WARN.
  if (
    typeof env.KAGENT_CAPABILITY_ALLOW_MISSING === 'string' &&
    env.KAGENT_CAPABILITY_ALLOW_MISSING.length > 0
  ) {
    extraEnv.push({
      name: 'KAGENT_CAPABILITY_ALLOW_MISSING',
      value: env.KAGENT_CAPABILITY_ALLOW_MISSING,
    });
  }
  // v0.1.9 context-awareness — threshold env vars (Pieces 3 + 4).
  // Helm values `agentPod.contextSafetyThreshold` (default 0.95) and
  // `agentPod.contextPressureThreshold` (default 0.7) are projected onto
  // the operator deployment and forwarded verbatim onto every spawned
  // agent-pod's env. The in-pod agent-loop reads these names exactly
  // (`KAGENT_CONTEXT_SAFETY_THRESHOLD` for the substrate-side refusal at
  // 95% — Piece 3; `KAGENT_CONTEXT_PRESSURE_THRESHOLD` for the
  // detector trigger at 70% — Piece 4). Both fire only when
  // `KAGENT_AGENT_MODEL_CONTEXT_WINDOW` is also set on the spawned pod
  // (resolved per-class above), so a chart that ships these without
  // any contextWindowTokens-bearing classes is harmless. Per
  // docs/CONTEXT-AWARENESS.md §4.1.
  if (
    typeof env.KAGENT_CONTEXT_SAFETY_THRESHOLD === 'string' &&
    env.KAGENT_CONTEXT_SAFETY_THRESHOLD.length > 0
  ) {
    extraEnv.push({
      name: 'KAGENT_CONTEXT_SAFETY_THRESHOLD',
      value: env.KAGENT_CONTEXT_SAFETY_THRESHOLD,
    });
  }
  if (
    typeof env.KAGENT_CONTEXT_PRESSURE_THRESHOLD === 'string' &&
    env.KAGENT_CONTEXT_PRESSURE_THRESHOLD.length > 0
  ) {
    extraEnv.push({
      name: 'KAGENT_CONTEXT_PRESSURE_THRESHOLD',
      value: env.KAGENT_CONTEXT_PRESSURE_THRESHOLD,
    });
  }
  // Audit-rev2 M12 follow-up — blackboard cap-claim trapdoor. Forward
  // the chart-side `agentPod.blackboard.failOpen=true` knob (which the
  // chart's _helpers.tpl gate paired with `acknowledgeUnsafe=true`)
  // verbatim onto every spawned agent-pod's env. The agent-pod's
  // main.ts treats only the literal "true" as on and emits a
  // structured boot-time WARN naming the consequence + the chart-time
  // gate (defense-in-depth). Default off — env stays unset on every
  // spawned pod, blackboard tools default-deny when no cap-claim is
  // present.
  if (env.KAGENT_AGENT_POD_BLACKBOARD_FAIL_OPEN === 'true') {
    extraEnv.push({
      name: 'KAGENT_BLACKBOARD_FAIL_OPEN',
      value: 'true',
    });
  }
  // WS-M — substrate kill switch + URL plumbing for the in-pod
  // ensure_agent_from_template tool. Forwarded only when the
  // template-server is enabled on the operator side; the chart binds
  // both flags to the same `agentPod.templates.enabled` values key so
  // they can't drift.
  if (env.KAGENT_TEMPLATES_ENABLED === 'true') {
    extraEnv.push({
      name: 'KAGENT_TEMPLATES_ENABLED',
      value: 'true',
    });
    if (
      typeof env.KAGENT_AGENT_POD_TEMPLATE_SERVER_URL === 'string' &&
      env.KAGENT_AGENT_POD_TEMPLATE_SERVER_URL.length > 0
    ) {
      extraEnv.push({
        name: 'KAGENT_TEMPLATE_SERVER_URL',
        value: env.KAGENT_AGENT_POD_TEMPLATE_SERVER_URL,
      });
    }
  }
  const pullPolicy = env.KAGENT_AGENT_POD_IMAGE_PULL_POLICY;
  // Artifact PVC plumbing — Helm sets KAGENT_ARTIFACT_PVC_NAME +
  // (optionally) KAGENT_ARTIFACT_MOUNT_PATH on the operator deployment;
  // we forward both into BuildJobSpecOptions so spawned Jobs mount the
  // PVC and the agent-pod's `write_artifact` tool can write under
  // <mountPath>/<task-uid>/<name>. When unset, no PVC plumbing is
  // added and the tool fails fast at boot if invoked.
  const artifactPvcName = env.KAGENT_ARTIFACT_PVC_NAME;
  const artifactMountPath = env.KAGENT_ARTIFACT_MOUNT_PATH;
  // v0.1 P3 wire-up — per-write byte cap forwarded onto every spawned
  // Job's env. Parsed here so a malformed Helm value (negative,
  // non-numeric) is dropped before it reaches the agent-pod (which
  // would then fall back to its compiled-in default — same outcome).
  const artifactMaxBytesRaw = env.KAGENT_ARTIFACT_MAX_BYTES;
  const artifactMaxBytes = ((): number | undefined => {
    if (typeof artifactMaxBytesRaw !== 'string' || artifactMaxBytesRaw.length === 0) {
      return undefined;
    }
    const n = Number(artifactMaxBytesRaw);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) return undefined;
    return n;
  })();

  // WS-A — security contexts for spawned agent pods. Helm's
  // `agentPodSecurityContext.pod` / `.container` are JSON-encoded
  // into env vars; we parse them here and forward into
  // BuildJobSpecOptions. Parse failure logs and falls back to
  // job-spec.ts defaults.
  const podSecurityContext = parseSecurityContextEnv<V1PodSecurityContext>(
    'KAGENT_AGENT_POD_SECURITY_CONTEXT',
    env.KAGENT_AGENT_POD_SECURITY_CONTEXT,
  );
  const containerSecurityContext = parseSecurityContextEnv<V1SecurityContext>(
    'KAGENT_AGENT_POD_CONTAINER_SECURITY_CONTEXT',
    env.KAGENT_AGENT_POD_CONTAINER_SECURITY_CONTEXT,
  );
  const agentPodNodeSelector = parseStringMapEnv(
    'KAGENT_AGENT_POD_NODE_SELECTOR_JSON',
    env.KAGENT_AGENT_POD_NODE_SELECTOR_JSON,
  );
  const agentPodResources = parseAgentPodResourcesEnv(env.KAGENT_AGENT_POD_RESOURCES_JSON);

  // RuntimeClass mapping per Agent.spec.sandboxProfile (WS-C). Helm
  // values `agentPod.runtimeClasses.{default,strict}` plumb through as
  // these env vars on the operator deployment. Empty string means
  // "not set — omit runtimeClassName for that profile" (cluster default
  // applies). When NEITHER env var is set the map is omitted entirely;
  // `buildJobSpec` then falls back to the deprecated
  // `opts.runtimeClassName` (which `buildJobSpecOptionsFromEnv` itself
  // never sets, leaving that field as a TS-only escape hatch).
  const runtimeClassDefault = env.KAGENT_RUNTIME_CLASS_DEFAULT;
  const runtimeClassStrict = env.KAGENT_RUNTIME_CLASS_STRICT;
  const runtimeClassesMap =
    typeof runtimeClassDefault === 'string' || typeof runtimeClassStrict === 'string'
      ? {
          default: typeof runtimeClassDefault === 'string' ? runtimeClassDefault : '',
          strict: typeof runtimeClassStrict === 'string' ? runtimeClassStrict : '',
        }
      : undefined;

  // Phase-2 modelClass — parse the cluster-supplied logical-class →
  // physical-model map. `parseModelClassesEnv` throws on malformed JSON
  // / non-object shapes (operator boot fails loud, intentional —
  // CrashLoop visibility beats a silent fall-back). Empty / unset env
  // → `{}`, which makes legacy Agents with literal `spec.model` work
  // unchanged (resolver hits the override path).
  const modelClassMap = parseModelClassesEnv(env.KAGENT_AGENT_MODEL_CLASSES_JSON);
  return {
    ...(typeof env.KAGENT_AGENT_POD_IMAGE === 'string' &&
      env.KAGENT_AGENT_POD_IMAGE.length > 0 && {
        image: env.KAGENT_AGENT_POD_IMAGE,
      }),
    ...((pullPolicy === 'Always' || pullPolicy === 'IfNotPresent' || pullPolicy === 'Never') && {
      imagePullPolicy: pullPolicy,
    }),
    ...(typeof env.KAGENT_AGENT_POD_IMAGE_PULL_SECRET === 'string' &&
      env.KAGENT_AGENT_POD_IMAGE_PULL_SECRET.length > 0 && {
        imagePullSecret: env.KAGENT_AGENT_POD_IMAGE_PULL_SECRET,
      }),
    ...(typeof env.KAGENT_AGENT_POD_SERVICE_ACCOUNT === 'string' &&
      env.KAGENT_AGENT_POD_SERVICE_ACCOUNT.length > 0 && {
        serviceAccountName: env.KAGENT_AGENT_POD_SERVICE_ACCOUNT,
      }),
    ...(typeof artifactPvcName === 'string' &&
      artifactPvcName.length > 0 && {
        artifactPvc: {
          claimName: artifactPvcName,
          ...(typeof artifactMountPath === 'string' &&
            artifactMountPath.length > 0 && { mountPath: artifactMountPath }),
          ...(typeof artifactMaxBytes === 'number' && { maxBytes: artifactMaxBytes }),
        },
      }),
    ...(podSecurityContext !== undefined && { podSecurityContext }),
    ...(containerSecurityContext !== undefined && { containerSecurityContext }),
    ...(agentPodNodeSelector !== undefined && { nodeSelector: agentPodNodeSelector }),
    ...(agentPodResources !== undefined && { resources: agentPodResources }),
    ...(runtimeClassesMap !== undefined && { runtimeClasses: runtimeClassesMap }),
    ...(extraEnv.length > 0 && { extraEnv }),
    // Phase-2 modelClass — always thread through, even when empty. The
    // resolver in job-spec.ts treats `{}` identically to an absent map
    // (legacy `spec.model` path); explicitly threading it keeps the
    // call signature uniform across reconciles + makes the value
    // visible in any future dump-the-options test/diagnostic.
    modelClassMap,
  };
}

/**
 * Parse a JSON-encoded security-context env var. Returns the parsed
 * object on success; THROWS on malformed input so the operator
 * fail-closes (CrashLoop) rather than silently dropping the
 * security-relevant config and re-rendering Jobs with the job-spec
 * defaults.
 *
 * Audit-rev2 L5: previously this returned `undefined` on parse failure
 * with a warn-log. Because the caller (`buildJobSpecOptionsFromEnv`)
 * passes `undefined` straight through, a typo'd JSON in
 * `KAGENT_AGENT_POD_SECURITY_CONTEXT` resulted in every spawned Job
 * silently inheriting the substrate defaults instead of the
 * cluster-operator-pinned posture. For security-relevant config that's
 * the wrong tradeoff: a CrashLooping operator surfaces immediately as
 * a `Failed` Pod (kubectl describe / Events / dashboard alert), while
 * a silent fall-through is invisible until a security audit catches it.
 */
function parseSecurityContextEnv<T>(varName: string, raw: string | undefined): T | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `[kagent-operator] ${varName} is malformed JSON — refusing to boot with default fall-through (security-relevant config must fail closed): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(
      `[kagent-operator] ${varName} is not a JSON object — refusing to boot with default fall-through (security-relevant config must fail closed)`,
    );
  }
  return parsed as T;
}

function parseStringMapEnv(
  varName: string,
  raw: string | undefined,
): Readonly<Record<string, string>> | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `[kagent-operator] ${varName} is malformed JSON — refusing to boot with default fall-through (agent-pod placement must fail closed): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(
      `[kagent-operator] ${varName} is not a JSON object — refusing to boot with default fall-through (agent-pod placement must fail closed)`,
    );
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== 'string') {
      throw new Error(
        `[kagent-operator] ${varName}.${key} is not a string — refusing to boot with default fall-through (agent-pod placement must fail closed)`,
      );
    }
    if (key.length > 0 && value.length > 0) out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Wiring container for the LLM-gateway admission reconciler. Built
 * lazily by `main()` only when KAGENT_ADMISSION_CONTROL_ENABLED=true
 * — when disabled, none of these informers are started and the only
 * surface area we add is one new ReconcileDeps field
 * (`admissionControlEnabled: false`).
 *
 * Keeps three informers (Job + ModelEndpoint + Agent) plus the
 * reconciler stitched together so `main()` can `start()` / `stop()`
 * them as a unit.
 */
interface AdmissionWiring {
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Exposed for tests + diagnostic logging — not invoked by main(). */
  reconciler: AdmissionReconciler;
  /**
   * C1-SIB-1 — Agent informer-cache reader exposed so the supervision
   * router can short-circuit its `fetchAgent` direct-API call. Returns
   * undefined on cache miss (informer hasn't synced yet). Only present
   * when admission wiring is constructed (admissionControlEnabled=true);
   * if admission is disabled, `supervisionRouterDeps.getAgentByName`
   * stays unset and the router falls through to the direct API call.
   */
  getAgentByName: (namespace: string, name: string) => Agent | undefined;
}

interface BuildAdmissionWiringInput {
  readonly kc: import('@kubernetes/client-node').KubeConfig;
  readonly batchApi: import('@kubernetes/client-node').BatchV1Api;
  readonly coreApi: CoreV1Api;
  readonly customApi: import('@kubernetes/client-node').CustomObjectsApi;
  readonly watchNamespace: string | undefined;
  /**
   * Wave 0 Audit (v0.1.15-audit-stream) — invoked once per successful
   * admission with the parent AgentTask's identifying fields. main()
   * wires this against an AuditPublisher when audit.enabled=true.
   * Optional: omit to disable audit emission entirely.
   */
  readonly emitAudit?: EmitTaskAdmittedFn;
  /**
   * v0.1.9 — cluster-level depth cap. When defined, the admission
   * reconciler refuses to un-suspend any Job whose KAGENT_TASK_DEPTH
   * exceeds it AND marks the underlying AgentTask Failed. Sourced
   * from `KAGENT_AGENT_POD_MAX_DEPTH` env in main().
   */
  readonly maxDepth?: number;
}

/**
 * Build the admission reconciler + its supporting informers. Caller
 * (`main()`) gates on KAGENT_ADMISSION_CONTROL_ENABLED so this
 * function never runs in the disabled path. All three informers
 * share the same namespace scoping as the existing AgentTask /
 * Job-Pod informers — when the operator runs cluster-wide
 * (`KAGENT_WATCH_NAMESPACE` unset) so does admission control.
 *
 * Why split into a helper rather than inline in main():
 *   - Keeps main() readable; the wiring touches three informers +
 *     three event subscriptions + the reconciler factory call.
 *   - Lets tests construct the same wiring against a fake KubeConfig
 *     without booting the entire operator (future smoke test).
 */
function buildAdmissionWiring(input: BuildAdmissionWiringInput): AdmissionWiring {
  const { kc, batchApi, coreApi, customApi, watchNamespace } = input;
  const managedBySelector = 'kagent.knuteson.io/managed-by=kagent-operator';

  // ---- Job informer (admission-cache flavor) -------------------------
  // Watches only Jobs we manage (label-selected). The cache exposes
  // .list(namespace?) which the reconciler reads on every tick.
  const jobListFn = async (): Promise<KubernetesListObject<V1Job>> => {
    const res =
      watchNamespace !== undefined
        ? await batchApi.listNamespacedJob({
            namespace: watchNamespace,
            labelSelector: managedBySelector,
          })
        : await batchApi.listJobForAllNamespaces({ labelSelector: managedBySelector });
    return res;
  };
  const jobLabelQuery = `labelSelector=${encodeURIComponent(managedBySelector)}`;
  const jobWatchPath =
    watchNamespace !== undefined
      ? `/apis/batch/v1/namespaces/${encodeURIComponent(watchNamespace)}/jobs?${jobLabelQuery}`
      : `/apis/batch/v1/jobs?${jobLabelQuery}`;
  const jobInformer: Informer<V1Job> & ObjectCache<V1Job> = makeInformer<V1Job>(
    kc,
    jobWatchPath,
    jobListFn,
  );

  // ---- ModelEndpoint informer ---------------------------------------
  const meListFn = async (): Promise<KubernetesListObject<ModelEndpoint>> => {
    /* eslint-disable @typescript-eslint/no-unsafe-assignment */
    const res =
      watchNamespace !== undefined
        ? await customApi.listNamespacedCustomObject({
            group: API_GROUP,
            version: API_VERSION,
            namespace: watchNamespace,
            plural: 'modelendpoints',
          })
        : await customApi.listClusterCustomObject({
            group: API_GROUP,
            version: API_VERSION,
            plural: 'modelendpoints',
          });
    /* eslint-enable @typescript-eslint/no-unsafe-assignment */
    return res as KubernetesListObject<ModelEndpoint>;
  };
  const meWatchPath =
    watchNamespace !== undefined
      ? `/apis/${API_GROUP}/${API_VERSION}/namespaces/${encodeURIComponent(watchNamespace)}/modelendpoints`
      : `/apis/${API_GROUP}/${API_VERSION}/modelendpoints`;
  const meInformer: Informer<ModelEndpoint> & ObjectCache<ModelEndpoint> =
    makeInformer<ModelEndpoint>(kc, meWatchPath, meListFn);

  // ---- Agent informer (per-Agent maxInFlightTasks lookup) -----------
  const agentListFn = async (): Promise<KubernetesListObject<Agent>> => {
    /* eslint-disable @typescript-eslint/no-unsafe-assignment */
    const res =
      watchNamespace !== undefined
        ? await customApi.listNamespacedCustomObject({
            group: API_GROUP,
            version: API_VERSION,
            namespace: watchNamespace,
            plural: 'agents',
          })
        : await customApi.listClusterCustomObject({
            group: API_GROUP,
            version: API_VERSION,
            plural: 'agents',
          });
    /* eslint-enable @typescript-eslint/no-unsafe-assignment */
    return res as KubernetesListObject<Agent>;
  };
  const agentWatchPath =
    watchNamespace !== undefined
      ? `/apis/${API_GROUP}/${API_VERSION}/namespaces/${encodeURIComponent(watchNamespace)}/agents`
      : `/apis/${API_GROUP}/${API_VERSION}/agents`;
  const agentInformer: Informer<Agent> & ObjectCache<Agent> = makeInformer<Agent>(
    kc,
    agentWatchPath,
    agentListFn,
  );

  // ---- Build the reconciler against the informer caches -------------
  const reconciler = buildAdmissionReconciler({
    enabled: true,
    inferenceAdmissionAtGateway: process.env.KAGENT_INFERENCE_ADMISSION_AT_GATEWAY === 'true',
    ...(process.env.KAGENT_LLM_GATEWAY_BASE_URL !== undefined && {
      inferenceGatewayBaseUrl: process.env.KAGENT_LLM_GATEWAY_BASE_URL,
    }),
    listJobs: (namespace) => {
      // Informer cache is namespace-keyed; passing undefined returns
      // the full cluster view. Reconciler does its own namespace
      // partitioning by reading job.metadata.namespace.
      return jobInformer.list(namespace);
    },
    listModelEndpoints: (namespace) => {
      const items = meInformer.list(namespace);
      // Defensive type-narrow — the apiserver validates schema, but
      // the cache returns whatever it received.
      return items.filter(isModelEndpoint);
    },
    lookupAgent: (namespace, name) => {
      const agent = agentInformer.get(name, namespace);
      return agent !== undefined && isAgent(agent) ? agent : undefined;
    },
    canUnsuspendJob: (job) => canUnsuspendManagedAgentJob(job, { coreApi, customApi }),
    unsuspendJob: (namespace, name) => unsuspendJobApi(batchApi, namespace, name),
    // Wave 0 Audit — pass through optional task.admitted emission hook.
    ...(input.emitAudit !== undefined && { emitAudit: input.emitAudit }),
    // v0.1.9 — depth cap + Failed-marker callback. When the operator
    // env carries `KAGENT_AGENT_POD_MAX_DEPTH`, admission refuses
    // depth-violating Jobs AND marks their AgentTasks Failed via the
    // existing WS-E condition-merge pipeline.
    ...(input.maxDepth !== undefined && { maxDepth: input.maxDepth }),
    markTaskFailed: async (ref, reason) => {
      const action = await markAgentTaskFailedFromExternal(
        ref,
        { reason: 'PolicyDenied', message: reason, source: 'job' },
        { customApi },
      );
      if (action.kind === 'marked-failed') {
        console.log(
          `[kagent-operator] admission: marked depth-violator ${ref.namespace}/${ref.name} Failed (was ${action.previousPhase})`,
        );
      }
    },
  });

  // ---- Subscribe events → re-evaluate ------------------------------
  // Per spec §3.2 + the WS-I "watch-cache discipline" pattern: the
  // reconciler is event-driven, NOT polled. Any add/update/delete on
  // a managed Job (suspend flip, completion, deletion) AND any
  // ModelEndpoint event (status.observedInFlight bump from the
  // gateway, spec change from GitOps) re-runs the admission pass.
  // Re-firing on every event is cheap when nothing has changed; the
  // reconciler issues zero patches when no Job is admittable.
  const fireOnJobEvent = (): void => {
    void reconciler.onJobEvent().catch((err: unknown) => {
      console.error('[kagent-operator] admission onJobEvent failed:', err);
    });
  };
  const fireOnMeEvent = (): void => {
    void reconciler.onModelEndpointEvent().catch((err: unknown) => {
      console.error('[kagent-operator] admission onModelEndpointEvent failed:', err);
    });
  };

  // Same restart policy as the AgentTask and Job/Pod watches (see superviseInformer).
  jobInformer.on('add', fireOnJobEvent);
  jobInformer.on('update', fireOnJobEvent);
  jobInformer.on('delete', fireOnJobEvent);
  superviseInformer('[kagent-operator] admission Job watch', jobInformer);

  meInformer.on('add', fireOnMeEvent);
  meInformer.on('update', fireOnMeEvent);
  meInformer.on('delete', fireOnMeEvent);
  superviseInformer('[kagent-operator] admission ModelEndpoint watch', meInformer);

  // Agent informer is read-on-demand (lookupAgent); we don't need to
  // re-evaluate on Agent events — the next Job or ModelEndpoint event
  // will pick up the new cap. We DO still need the watch open so the
  // cache stays warm.
  superviseInformer('[kagent-operator] admission Agent watch', agentInformer);

  return {
    async start(): Promise<void> {
      await jobInformer.start();
      await meInformer.start();
      await agentInformer.start();
    },
    async stop(): Promise<void> {
      try {
        await jobInformer.stop();
      } catch (err) {
        console.error('[kagent-operator] admission Job informer stop failed:', err);
      }
      try {
        await meInformer.stop();
      } catch (err) {
        console.error('[kagent-operator] admission ModelEndpoint informer stop failed:', err);
      }
      try {
        await agentInformer.stop();
      } catch (err) {
        console.error('[kagent-operator] admission Agent informer stop failed:', err);
      }
    },
    reconciler,
    // C1-SIB-1 — Agent informer-cache reader for supervision-router.
    getAgentByName: (namespace, name) => {
      const a = agentInformer.get(name, namespace);
      return a !== undefined && isAgent(a) ? a : undefined;
    },
  };
}

async function canUnsuspendManagedAgentJob(
  job: V1Job,
  deps: { readonly coreApi: CoreV1Api; readonly customApi: CustomObjectsApi },
): Promise<CanUnsuspendJobResult> {
  const namespace = job.metadata?.namespace ?? 'default';
  const jobName = job.metadata?.name ?? '(no-name)';
  if (hasDeletionTimestamp(job.metadata?.deletionTimestamp)) {
    return { ok: false, reason: 'Job is deleting' };
  }

  const ownerRef = job.metadata?.ownerReferences?.find((ref) => ref.kind === 'AgentTask');
  const taskName = job.metadata?.labels?.['kagent.knuteson.io/task'] ?? ownerRef?.name;
  if (typeof taskName !== 'string' || taskName.length === 0) {
    return { ok: false, reason: 'missing owning AgentTask reference' };
  }

  let task: AgentTask;
  try {
    const res: unknown = await deps.customApi.getNamespacedCustomObject({
      group: API_GROUP,
      version: API_VERSION,
      namespace,
      plural: 'agenttasks',
      name: taskName,
    });
    task = res as AgentTask;
  } catch (err) {
    if (isKubeNotFound(err)) {
      return { ok: false, reason: `owning AgentTask ${namespace}/${taskName} not found` };
    }
    return {
      ok: false,
      reason: `failed to verify owning AgentTask ${namespace}/${taskName}: ${errorMessage(err)}`,
    };
  }

  if (hasDeletionTimestamp(task.metadata?.deletionTimestamp)) {
    return { ok: false, reason: `owning AgentTask ${namespace}/${taskName} is deleting` };
  }
  const taskUid = task.metadata?.uid;
  if (
    typeof ownerRef?.uid === 'string' &&
    ownerRef.uid.length > 0 &&
    typeof taskUid === 'string' &&
    taskUid.length > 0 &&
    ownerRef.uid !== taskUid
  ) {
    return {
      ok: false,
      reason: `owning AgentTask UID mismatch for ${namespace}/${taskName}`,
    };
  }

  for (const volume of job.spec?.template?.spec?.volumes ?? []) {
    const configMapName = volume.configMap?.name;
    if (typeof configMapName === 'string' && configMapName.length > 0) {
      const exists = await readConfigMapExists(deps.coreApi, namespace, configMapName);
      if (!exists.ok) return exists;
    }
    const secretName = volume.secret?.secretName;
    if (typeof secretName === 'string' && secretName.length > 0) {
      const exists = await readSecretExists(deps.coreApi, namespace, secretName);
      if (!exists.ok) return exists;
    }
  }

  if (jobName === '(no-name)') return { ok: false, reason: 'Job is missing metadata.name' };
  return { ok: true };
}

async function readConfigMapExists(
  coreApi: CoreV1Api,
  namespace: string,
  name: string,
): Promise<CanUnsuspendJobResult> {
  try {
    await coreApi.readNamespacedConfigMap({ namespace, name });
    return { ok: true };
  } catch (err) {
    if (isKubeNotFound(err)) return { ok: false, reason: `missing ConfigMap ${namespace}/${name}` };
    return {
      ok: false,
      reason: `failed to verify ConfigMap ${namespace}/${name}: ${errorMessage(err)}`,
    };
  }
}

async function readSecretExists(
  coreApi: CoreV1Api,
  namespace: string,
  name: string,
): Promise<CanUnsuspendJobResult> {
  try {
    await coreApi.readNamespacedSecret({ namespace, name });
    return { ok: true };
  } catch (err) {
    if (isKubeNotFound(err)) return { ok: false, reason: `missing Secret ${namespace}/${name}` };
    return {
      ok: false,
      reason: `failed to verify Secret ${namespace}/${name}: ${errorMessage(err)}`,
    };
  }
}

function hasDeletionTimestamp(value: unknown): boolean {
  return value !== undefined && value !== null;
}

function isKubeNotFound(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const candidate = err as { code?: unknown; statusCode?: unknown; body?: unknown };
  if (candidate.code === 404 || candidate.statusCode === 404) return true;
  if (typeof candidate.body === 'object' && candidate.body !== null) {
    const body = candidate.body as { code?: unknown; reason?: unknown };
    return body.code === 404 || body.reason === 'NotFound';
  }
  return false;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Route a Job watch event into `surfaceFailure` after applying the
 * verifier-Job guard.
 *
 * Audit Rev2 BLOCKER B3: verifier Jobs carry both
 * `kagent.knuteson.io/managed-by=kagent-operator` (so they pass the
 * job-watch label selector) AND `kagent.knuteson.io/task=<parent>` (so
 * `parentTaskRef` resolves to the parent AgentTask). Without this
 * guard, a verifier Job that exits non-zero (a "fail" verdict) would
 * route through `markAgentTaskFailedFromExternal` and append a
 * `JobFailedAfterComplete` condition to the parent AgentTask, even
 * though the parent already terminated successfully and the verdict
 * lives on `status.verification`, not on the parent's phase.
 *
 * The fix is one early `return` keyed on `VERIFIER_JOB_LABEL=true`. The
 * verifier reconciler patches `status.verification` directly; job-watch
 * has no business observing those Jobs.
 *
 * Exported for unit testing — see `job-route.test.ts`.
 */
export async function routeJobEventToFailureSurface(
  job: V1Job,
  surfaceFailure: (
    ref: { namespace: string; name: string },
    failure: { reason: string; message: string; source: 'job' | 'pod' },
  ) => Promise<void>,
): Promise<void> {
  // B3 guard: verifier Jobs are not in scope for job-watch's failure
  // surfacing. Their verdicts flow through `status.verification`.
  if (isVerifierJob(job)) return;
  const ref = parentTaskRef(job);
  if (ref === null) return;
  const verdict = detectJobFailure(job);
  if (verdict !== null) await surfaceFailure(ref, verdict);
}

/**
 * Build the watch handler given a set of reconcile dependencies. The
 * informer fires onAdd/onUpdate/onDelete; we route add+update through
 * reconcile (which is idempotent — re-reconciling a phase=Dispatched
 * task is a no-op short-circuit). Delete is a logging-only path
 * because the Job is OwnerRef'd to the AgentTask, so K8s GC removes
 * the Job (and its Pod) automatically when the AgentTask disappears.
 *
 * Two-pass routing on add/update:
 *
 *   1. ALWAYS run `reconcileAgentTask(task)` — the existing dispatch
 *      path. Idempotent for terminal/Dispatched phases.
 *   2. WHEN the event resource carries parent-task metadata written by
 *      `buildChildTaskManifest` (label/annotation/ownerRef), ALSO run
 *      `reconcileParentFromChildEvent(parentRef)` so the parent's
 *      `status.children` / `status.aggregatePhase` projection stays
 *      live. This is the Workstream 5 / Phase 5 wire-up — see
 *      `docs/TASK-GRAPH.md` §3 for the rationale (operator-driven
 *      parent re-reconcile, no in-pod NATS subscription in v0.1).
 *
 * The two paths are independent: failures in one are logged but never
 * propagate to the other. This keeps a misbehaving child-aggregation
 * path from blocking dispatch (and vice versa).
 *
 * Exported for tests and for any embedded harness that wants to drive
 * the operator without booting an informer.
 */
export function buildHandler(
  deps: ReconcileDeps,
  supervisionDeps?: SupervisionHandlerDeps,
  blackboardHandler?: BlackboardHandlerDeps,
  verifierHandler?: VerifierHandlerDeps,
  health?: InformerHealth,
): AgentTaskHandler {
  return {
    async onAdd(task) {
      health?.recordEvent('agenttask');
      const result = await reconcileAgentTask(task, deps);
      logResult('add', task, result);
      await maybeReconcileParent('add', task, deps);
      // A task that failed while the operator was down is seen first as an add.
      await maybeContinue(task, deps);
      await maybeRouteSupervision(task, supervisionDeps);
      // === Wave 3 — Blackboard ===
      // v0.4.1-blackboard. Provision the per-task-tree NATS KV
      // bucket on root admission. No-op for child tasks + for root
      // tasks already in a terminal phase (the destroy path on
      // onUpdate handles GC). See blackboard-router.ts for the pure
      // decision logic.
      await maybeRouteBlackboard(task, blackboardHandler);
    },
    async onUpdate(task) {
      health?.recordEvent('agenttask');
      const result = await reconcileAgentTask(task, deps);
      logResult('update', task, result);
      // === v0.1.7-rig.2 — Substrate verifier ===
      // Post-completion `verifyContract` substrate hook (per
      // docs/WAVES.md §6.3 deliverable 7). When enabled, the verifier
      // reconciler picks Completed AgentTasks with a verifyContract
      // and dispatches the script-Job or LLM-judge gateway call. Runs
      // BEFORE the completion-contract enforcement so the verifier's
      // patched `status.verification` lands in the same informer
      // event as the contract validation (admission already passed
      // — the verifier is a separate gate).
      await maybeRouteVerifier(task, verifierHandler);
      // v0.2.0-typed-io — when the agent-pod's terminal write lands a
      // Completed phase, validate that all required Agent.spec.outputs
      // are present in status.outputs. Missing → force Failed +
      // contract.violated audit. Idempotent: re-firing on relist is
      // safe (the merge-patch with phase=Failed becomes a no-op once
      // landed). Run BEFORE supervision: a forced-Failed transition
      // here is exactly the kind of structured failure supervision
      // exists to act on (and re-firing supervision on relist is the
      // mechanism that closes the loop, not this onUpdate path).
      await maybeEnforceCompletionContract(task, deps);
      await maybeContinue(task, deps);
      try {
        const reaped = await reapTaskSandboxes(task, deps);
        if (reaped > 0) {
          console.log(
            `[kagent-operator] code sandbox: removed ${String(reaped)} for finished task ${task.metadata.namespace ?? 'default'}/${task.metadata.name ?? '(no-name)'}`,
          );
        }
      } catch (err) {
        console.warn('[kagent-operator] code sandbox reap failed:', err);
      }
      try {
        if ((await maybeAnnotateTemplateCandidate(task, deps)) === 'annotated') {
          console.log(
            `[kagent-operator] template candidate: annotated ${task.metadata.namespace ?? 'default'}/${task.metadata.name ?? '(no-name)'} for the review queue`,
          );
        }
      } catch (err) {
        // A failed annotation must be visible: the candidate otherwise never
        // reaches the review queue and nothing says why.
        console.warn('[kagent-operator] template candidate annotation failed:', err);
      }
      // === Phase 5 P4 — supervision-aware parent re-aggregate
      // ordering ===
      //
      // When a CHILD task transitions to phase=Failed AND supervision
      // is enabled for this operator, run supervision BEFORE the
      // parent re-aggregate so the parent's projection reflects
      // post-supervision state (e.g. siblings the supervisor just
      // marked `supervision_terminated`). When supervision is
      // disabled, OR the failed task is a root (no parent), OR the
      // child reached any non-Failed terminal phase, run the parent
      // re-aggregate first as before. See `docs/TASK-GRAPH.md` §4
      // and `docs/ROADMAP.md` Phase 5.
      const isFailedChildWithSupervision =
        task.status?.phase === 'Failed' &&
        typeof task.metadata.labels?.[PARENT_TASK_UID_LABEL] === 'string' &&
        (task.metadata.labels[PARENT_TASK_UID_LABEL] ?? '').length > 0 &&
        supervisionDeps !== undefined &&
        supervisionDeps.enabled;

      if (isFailedChildWithSupervision) {
        // Supervision FIRST: it may mark sibling tasks Failed
        // (`supervision_terminated`), shifting the projection's
        // failureCount before we record the snapshot.
        await maybeRouteSupervision(task, supervisionDeps);
        await maybeReconcileParent('update', task, deps);
      } else {
        // Default order — parent re-aggregate first; supervision
        // runs second (and only fires for `phase: Failed` tasks).
        await maybeReconcileParent('update', task, deps);
        await maybeRouteSupervision(task, supervisionDeps);
      }

      // === Wave 3 — Blackboard ===
      // GC the bucket on terminal phase transition. Re-fires safely
      // on relist (manager.destroyBucket is idempotent on
      // bucket-not-found).
      await maybeRouteBlackboard(task, blackboardHandler);
    },
    onDelete(task) {
      health?.recordEvent('agenttask');
      console.log(
        `[kagent-operator] delete AgentTask ${task.metadata.namespace ?? '(no-ns)'}/${task.metadata.name ?? '(no-name)'} (Job GC by ownerRef)`,
      );
    },
    onError(err) {
      // M21 — emit `substrate.informer_error` (structured stdout +
      // metric counter) before the legacy console.error so log-scraping
      // dashboards can pattern-match the event without parsing the
      // free-form trailing message.
      health?.recordError('agenttask', err);
      console.error('[kagent-operator] watch error:', err);
    },
  };
}

/* === Wave 3 — Blackboard ===
 * v0.4.1-blackboard. The handler routes AgentTask events through
 * `decideBlackboardAction` and dispatches `ensureBucket` /
 * `destroyBucket` on the operator's `BlackboardBucketManager`.
 * Best-effort: failures log loudly but never propagate.
 */
export interface BlackboardHandlerDeps {
  readonly enabled: boolean;
  readonly manager: BlackboardManagerLike;
}

export interface BlackboardManagerLike {
  ensureBucket(rootUid: string, opts?: { readonly ttlMs?: number }): Promise<unknown>;
  destroyBucket(rootUid: string): Promise<{ destroyed: boolean }>;
}

async function maybeRouteBlackboard(
  task: import('./crds/index.js').AgentTask,
  blackboard: BlackboardHandlerDeps | undefined,
): Promise<void> {
  if (blackboard === undefined) return;
  if (!blackboard.enabled) return;
  const decision = decideBlackboardAction(task);
  if (decision.kind === 'noop') return;
  const id = `${task.metadata.namespace ?? '(no-ns)'}/${task.metadata.name ?? '(no-name)'}`;
  try {
    if (decision.kind === 'ensure') {
      await blackboard.manager.ensureBucket(decision.rootUid, {
        ...(decision.ttlMs !== undefined && { ttlMs: decision.ttlMs }),
      });
    } else {
      await blackboard.manager.destroyBucket(decision.rootUid);
    }
  } catch (err) {
    // Best-effort — keep the operator running.
    console.warn(
      `[kagent-operator/blackboard] ${decision.kind} for ${id} failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/* === Wave 2 — Supervision ===
 * Wired by the buildHandler factory; passed in alongside the v0.1
 * ReconcileDeps so the handler can route Failed events through the
 * supervision strategy engine without bloating ReconcileDeps. Tests
 * leave `supervisionDeps` undefined; production wiring constructs
 * the SupervisionRouterDeps from the same informer/audit objects. */
export interface SupervisionHandlerDeps {
  readonly enabled: boolean;
  readonly router: SupervisionRouterDeps;
}

/* === v0.1.7-rig.2 — Substrate verifier ===
 * Wired by the buildHandler factory; passed in alongside the v0.1
 * ReconcileDeps so the handler can route Completed events through the
 * verifier reconciler without bloating ReconcileDeps. Tests leave
 * `verifierHandler` undefined; production wiring constructs the
 * VerifierReconciler from the same customApi/batchApi/coreApi clients
 * + audit publisher + Langfuse fetcher used elsewhere. */
export interface VerifierHandlerDeps {
  readonly enabled: boolean;
  readonly reconciler: VerifierReconcilerLike;
}

export interface VerifierReconcilerLike {
  onAgentTaskUpdate(
    task: import('./crds/index.js').AgentTask,
  ): Promise<{ readonly action: 'verified' | 'skipped' }>;
}

async function maybeRouteVerifier(
  task: import('./crds/index.js').AgentTask,
  verifierDeps: VerifierHandlerDeps | undefined,
): Promise<void> {
  if (verifierDeps === undefined) return;
  if (!verifierDeps.enabled) return;
  // The verifier's own gate skips non-Completed / no-contract /
  // already-verified tasks. We don't pre-filter here — re-firing on
  // every relist is cheap and keeps the wiring referentially
  // transparent.
  try {
    const result = await verifierDeps.reconciler.onAgentTaskUpdate(task);
    const id = `${task.metadata.namespace ?? '(no-ns)'}/${task.metadata.name ?? '(no-name)'}`;
    if (result.action === 'verified') {
      console.log(`[kagent-operator/verifier] ${id} verified`);
    } else {
      console.debug(`[kagent-operator/verifier] ${id} → skipped`);
    }
  } catch (err) {
    // Verifier reconciler swallows its own errors — if one bubbles
    // here it's a wiring bug; log + continue.
    console.error('[kagent-operator/verifier] reconciler raised:', err);
  }
}

async function maybeRouteSupervision(
  task: import('./crds/index.js').AgentTask,
  supervisionDeps: SupervisionHandlerDeps | undefined,
): Promise<void> {
  if (supervisionDeps === undefined) return;
  if (!supervisionDeps.enabled) return;
  if (task.status?.phase !== 'Failed') return;
  try {
    const result = await routeFailureForSupervision(task, supervisionDeps.router);
    const id = `${task.metadata.namespace ?? '(no-ns)'}/${task.metadata.name ?? '(no-name)'}`;
    if (result.kind === 'applied') {
      console.log(
        `[kagent-operator] supervision: ${id} → ${result.decision.strategy}/${result.decision.action} ` +
          `targets=${result.decision.targets.length.toString()} ` +
          `restart-limit-tripped=${result.restartLimitTripped.length.toString()}`,
      );
    } else if (result.kind === 'infra-fault-observed') {
      console.log(`[kagent-operator] supervision: ${id} → infra fault observed: ${result.reason}`);
    } else if (result.kind === 'escalated') {
      console.warn(
        `[kagent-operator] supervision: ${id} → escalation depth cap reached (${result.depth.toString()})`,
      );
    } else {
      console.debug(`[kagent-operator] supervision: ${id} → no-op (${result.reason})`);
    }
  } catch (err) {
    console.error('[kagent-operator] supervision-router raised:', err);
  }
}

/**
 * v0.2.0-typed-io — fetch the target Agent and run the completion
 * contract validator. No-op when the task isn't in `phase: Completed`
 * (the validator inside also short-circuits — this is a cheap pre-check
 * to avoid the Agent GET in the hot path).
 *
 * Errors are logged and swallowed: the validator's correctness is
 * desirable but not request-critical, and re-firing on the next
 * informer event is safe (merge-patch idempotent).
 */
export const ANNOTATION_TEMPLATE_CANDIDATE = 'kagent.knuteson.io/template-candidate';
export const TEMPLATE_CANDIDATE_MEDIA_TYPE = 'application/x-kagent-template-candidate+yaml';

/**
 * A Completed task that produced a template candidate artifact
 * (`application/x-kagent-template-candidate+yaml`) is marked for the review
 * queue: the workbench lists candidate rows by this annotation and its
 * accept path creates the AgentTemplate from the artifact. Agents may not
 * patch their own metadata (agent-pod RBAC covers status only), so the
 * operator, which owns the CR, sets it. Merge-patch, idempotent.
 */
/** Label the tool-gateway puts on a task's code sandbox Jobs (pod-code-runner.ts). */
export const SANDBOX_TASK_LABEL = 'kagent.knuteson.io/sandbox-task';

/**
 * A finished task's code sandboxes end with it, instead of idling for their
 * full timeout on a busy node (2026-09-28: seven sandboxes, most for finished
 * tasks, left a verifier unschedulable). Only tasks that finished in the last
 * hour are looked at, so informer resyncs over hundreds of old tasks cost
 * nothing; an older task's sandbox has already exited on its idle timeout.
 */
export async function reapTaskSandboxes(
  task: import('./crds/index.js').AgentTask,
  deps: Pick<ReconcileDeps, 'batchApi'>,
  now: number = Date.now(),
): Promise<number> {
  const phase = task.status?.phase;
  if (phase !== 'Completed' && phase !== 'Failed') return 0;
  const uid = task.metadata.uid;
  const completedAt = Date.parse(task.status?.completedAt ?? '');
  if (uid === undefined || Number.isNaN(completedAt) || now - completedAt > 3_600_000) return 0;
  const jobs = await deps.batchApi.listJobForAllNamespaces({
    labelSelector: `${SANDBOX_TASK_LABEL}=${uid}`,
  });
  let removed = 0;
  for (const job of jobs.items) {
    const name = job.metadata?.name;
    const namespace = job.metadata?.namespace;
    if (name === undefined || namespace === undefined) continue;
    await deps.batchApi.deleteNamespacedJob({ name, namespace, propagationPolicy: 'Background' });
    removed += 1;
  }
  return removed;
}

export async function maybeAnnotateTemplateCandidate(
  task: import('./crds/index.js').AgentTask,
  deps: Pick<ReconcileDeps, 'customApi'>,
): Promise<'no-op' | 'annotated'> {
  // A candidate's standing is its verifier verdict, not whether the task that
  // filed it finished cleanly: a run that ran out of time still filed it.
  if (task.status?.phase !== 'Completed' && task.status?.phase !== 'Failed') return 'no-op';
  const annotations = task.metadata.annotations ?? {};
  if (annotations[ANNOTATION_TEMPLATE_CANDIDATE] !== undefined) return 'no-op';
  const artifacts = task.status.artifacts ?? [];
  const candidate = artifacts.find((a) => a.mediaType === TEMPLATE_CANDIDATE_MEDIA_TYPE);
  if (candidate === undefined) return 'no-op';
  // The template is named after the candidate artifact (e.g. check-egressmeter),
  // not after the task that happened to file it.
  const proposedName =
    typeof candidate.name === 'string' &&
    /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/.test(candidate.name)
      ? candidate.name
      : undefined;
  const namespace = task.metadata.namespace ?? 'default';
  const name = task.metadata.name ?? '';
  if (name.length === 0) return 'no-op';
  await deps.customApi.patchNamespacedCustomObject(
    {
      group: 'kagent.knuteson.io',
      version: 'v1alpha1',
      namespace,
      plural: 'agenttasks',
      name,
      body: {
        metadata: {
          annotations: {
            [ANNOTATION_TEMPLATE_CANDIDATE]: 'true',
            ...(proposedName !== undefined && {
              'kagent.knuteson.io/proposed-template-name': proposedName,
            }),
          },
        },
      },
    },
    mergePatchOptions,
  );
  return 'annotated';
}

async function maybeEnforceCompletionContract(
  task: import('./crds/index.js').AgentTask,
  deps: ReconcileDeps,
): Promise<void> {
  if (task.status?.phase !== 'Completed') return;
  const agentName =
    typeof task.spec.targetAgent === 'string' && task.spec.targetAgent.length > 0
      ? task.spec.targetAgent
      : undefined;
  if (agentName === undefined) return; // capability-targeted tasks: out of scope for v0.2.0
  const namespace = task.metadata.namespace ?? 'default';
  let agent: import('./crds/index.js').Agent | undefined;
  try {
    /* eslint-disable @typescript-eslint/no-unsafe-assignment */
    const res = await deps.customApi.getNamespacedCustomObject({
      group: 'kagent.knuteson.io',
      version: 'v1alpha1',
      namespace,
      plural: 'agents',
      name: agentName,
    });
    /* eslint-enable @typescript-eslint/no-unsafe-assignment */
    if (res !== null && typeof res === 'object' && (res as { kind?: unknown }).kind === 'Agent') {
      agent = res as import('./crds/index.js').Agent;
    }
  } catch (err) {
    console.warn(
      `[kagent-operator] enforceCompletionContract: failed to fetch Agent ${namespace}/${agentName}; skipping:`,
      err,
    );
    return;
  }
  if (agent === undefined) return;
  try {
    const { enforceCompletionContract } = await import('./reconcile.js');
    const action = await enforceCompletionContract(task, agent, deps);
    if (action === 'forced-failed') {
      console.log(
        `[kagent-operator] enforceCompletionContract: forced Failed on ${namespace}/${task.metadata.name ?? '(no-name)'} — required outputs missing`,
      );
    }
  } catch (err) {
    console.warn('[kagent-operator] enforceCompletionContract raised:', err);
  }
}

/**
 * A task that failed for want of time is followed by a continuation task
 * when its Agent allows it (continuation.ts). Creating the continuation is
 * idempotent on its name, so a repeated event is harmless. Never throws:
 * a failed continuation must not disturb the rest of the event.
 */
export async function maybeContinue(
  task: import('./crds/index.js').AgentTask,
  deps: Pick<ReconcileDeps, 'customApi'>,
  now: Date = new Date(),
): Promise<'continued' | 'exists' | 'skipped'> {
  if (task.status?.phase !== 'Failed') return 'skipped';
  const agentName = task.spec.targetAgent;
  if (typeof agentName !== 'string' || agentName.length === 0) return 'skipped';
  const namespace = task.metadata.namespace ?? 'default';
  const id = `${namespace}/${task.metadata.name ?? '(no-name)'}`;
  try {
    const { planContinuation, MAX_CONTINUATIONS_ANNOTATION } = await import('./continuation.js');
    const agent = (await deps.customApi.getNamespacedCustomObject({
      group: 'kagent.knuteson.io',
      version: 'v1alpha1',
      namespace,
      plural: 'agents',
      name: agentName,
    })) as import('./crds/index.js').Agent;
    const plan = planContinuation(task, agent, now);
    if ('skip' in plan) {
      // Only an opted-in Agent's refusals are worth a log line.
      if (agent.metadata.annotations?.[MAX_CONTINUATIONS_ANNOTATION] !== undefined) {
        console.log(`[kagent-operator] continuation: ${id} not continued (${plan.skip})`);
      }
      return 'skipped';
    }
    try {
      await deps.customApi.createNamespacedCustomObject({
        group: 'kagent.knuteson.io',
        version: 'v1alpha1',
        namespace,
        plural: 'agenttasks',
        body: plan.continuation,
      });
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      if (code === 409) return 'exists';
      throw err;
    }
    console.log(
      `[kagent-operator] continuation: ${id} → ${plan.continuation.metadata.name} ` +
        `(${task.status.error ?? 'failed'})`,
    );
    return 'continued';
  } catch (err) {
    console.warn(`[kagent-operator] continuation: ${id} failed:`, err);
    return 'skipped';
  }
}

/**
 * If the event resource carries the parent-task labels written by
 * `buildChildTaskManifest`, fire `reconcileParentFromChildEvent` for
 * the parent. Logs failures but never re-throws — the dispatch path
 * for THIS task already completed; we don't want a parent-aggregation
 * hiccup to surface as a watch error and trigger informer restart.
 */
async function maybeReconcileParent(
  verb: 'add' | 'update',
  task: import('./crds/index.js').AgentTask,
  deps: ReconcileDeps,
): Promise<void> {
  const parentRef = parentTaskRefFromChild(task);
  if (parentRef === null) return;
  // Phase 5 P4 — capture the triggering child's UID so the
  // `parent.children_aggregated` audit event can correlate the
  // parent-status patch back to the child event that caused it.
  // Undefined when the child has no UID (defensive — apiserver always
  // stamps one on creation).
  const triggeredByChildUid =
    typeof task.metadata.uid === 'string' && task.metadata.uid.length > 0
      ? task.metadata.uid
      : undefined;
  try {
    const action = await reconcileParentFromChildEvent(
      { namespace: parentRef.namespace, name: parentRef.name },
      {
        customApi: deps.customApi,
        // WS-I: forward informer-cache + cycle-event hooks when the
        // operator boot wired them. Tests typically leave them unset
        // (which intentionally makes the function fall back to a fresh
        // API list and skip cycle detection — see ReconcileDeps docs).
        ...(deps.listChildrenForParent !== undefined && {
          listChildren: deps.listChildrenForParent,
        }),
        ...(deps.getTaskByUid !== undefined && { getTaskByUid: deps.getTaskByUid }),
        ...(deps.emitCycleEvent !== undefined && { emitCycleEvent: deps.emitCycleEvent }),
        // Phase 5 P4 — audit hook + the triggering child's UID. When
        // the audit publisher is unconfigured the hook is undefined
        // and `reconcileParentFromChildEvent` no-ops the emission.
        ...(deps.emitParentChildrenAggregated !== undefined && {
          emitParentChildrenAggregated: deps.emitParentChildrenAggregated,
        }),
        ...(triggeredByChildUid !== undefined && { triggeredByChildUid }),
      },
    );
    const childId = `${task.metadata.namespace ?? '(no-ns)'}/${task.metadata.name ?? '(no-name)'}`;
    const parentId = `${parentRef.namespace}/${parentRef.name}`;
    if (action.kind === 'updated') {
      console.log(
        `[kagent-operator] ${verb} ${childId} → re-aggregated parent ${parentId} ` +
          `(aggregatePhase=${action.aggregatePhase}, children=${action.childCount})`,
      );
    } else if (action.kind === 'unchanged') {
      // Idempotency hit — no etcd write. Logged at debug level only;
      // re-firing on every relist of every child would otherwise spam
      // `kubectl logs` for no operational signal.
      console.debug(
        `[kagent-operator] ${verb} ${childId} → parent ${parentId} projection unchanged ` +
          `(aggregatePhase=${action.aggregatePhase}, children=${action.childCount})`,
      );
    } else {
      console.log(
        `[kagent-operator] ${verb} ${childId} → parent re-aggregate skipped (${action.reason})`,
      );
    }
  } catch (err) {
    console.error(
      `[kagent-operator] ${verb} ${task.metadata.namespace ?? '(no-ns)'}/${task.metadata.name ?? '(no-name)'} ` +
        `parent re-aggregate failed for ${parentRef.namespace}/${parentRef.name}:`,
      err,
    );
  }
}

function logResult(
  verb: 'add' | 'update',
  task: { metadata: { namespace?: string; name?: string } },
  result: { action: string; reason?: string; jobName?: string },
): void {
  const id = `${task.metadata.namespace ?? '(no-ns)'}/${task.metadata.name ?? '(no-name)'}`;
  const tail = result.jobName !== undefined ? ` job=${result.jobName}` : '';
  const why = result.reason !== undefined ? ` (${result.reason})` : '';
  console.log(`[kagent-operator] ${verb} ${id} → ${result.action}${tail}${why}`);
}

/**
 * M4 — re-populate `IdempotencyCache` from informer first-sync.
 *
 * Walks every AgentTask the informer cache holds and seeds an entry for
 * each one whose status is terminal-Completed AND whose
 * `spec.idempotencyKey` is set. The seeded entry uses the cluster-side
 * `task.metadata.uid` as the originatingTask + the task's recorded
 * outputs.
 *
 * Idempotent — re-runs on every primary-informer start are safe (the
 * cache's `seed()` method is a no-op when an entry already exists).
 *
 * Tasks targeted by `spec.targetCapability` (capability-only, no
 * `spec.targetAgent` resolved on the spec) are skipped: we don't have
 * the resolver in the seed path. The first replay attempt for those
 * tasks falls back to a `miss` and the regular reconcile path runs;
 * downstream protection comes from the JetStream `Nats-Msg-Id`
 * deduplication on dispatch.
 */
export function seedIdempotencyCacheFromInformer(
  cache: IdempotencyCache,
  tasks: readonly import('./crds/index.js').AgentTask[],
): { seeded: number; skipped: number } {
  let seeded = 0;
  let skipped = 0;
  for (const task of tasks) {
    if (task.status?.phase !== 'Completed') {
      skipped++;
      continue;
    }
    const k = task.spec.idempotencyKey;
    if (typeof k !== 'string' || k.length === 0) {
      skipped++;
      continue;
    }
    // Capability-only tasks are skipped — we don't have the registry
    // resolver here. The substrate's regular reconcile re-resolves on
    // any replay.
    const agentName = task.spec.targetAgent;
    if (typeof agentName !== 'string' || agentName.length === 0) {
      skipped++;
      continue;
    }
    const key = deriveIdempotencyKey(task, agentName);
    if (key === null) {
      skipped++;
      continue;
    }
    try {
      const inputHash = hashTaskInputs(task);
      const fresh = cache.seed(key, inputHash, task.metadata.uid ?? '', task.status.outputs ?? []);
      if (fresh) {
        seeded++;
      } else {
        skipped++;
      }
    } catch (err) {
      // Defensive — a malformed task in the cache (e.g. inputs that
      // can't be hashed) must not block boot. Log + skip.
      console.warn(
        `[kagent-operator] M4 seed: failed to hash inputs for ${task.metadata.namespace ?? '?'}/${task.metadata.name ?? '?'}: ${err instanceof Error ? err.message : String(err)}`,
      );
      skipped++;
    }
  }
  if (seeded > 0 || skipped > 0) {
    console.log(
      `[kagent-operator] M4 idempotency cache seeded from informer first-sync: seeded=${seeded.toString()} skipped=${skipped.toString()}`,
    );
  }
  return { seeded, skipped };
}

/**
 * Bounded insertion-order set with FIFO eviction. Used by the locality
 * sample-recorder to dedupe per-task Completed transitions without
 * letting the seen-set grow unbounded.
 *
 * Audit-rev2 L6: the previous implementation used `new Set<string>()`
 * with a `if (size > N) clear()` reset, which is a memory bound but
 * not LRU — at the cliff, every entry is dropped at once and the
 * dedupe property is lost for the duration of the next informer scan
 * (and the same Completed task gets re-recorded). This bounded set
 * evicts only the oldest entry once the cap is hit, preserving recent
 * dedupe history. Map preserves insertion order in JS; the
 * delete-on-readd trick refreshes recency, which we DON'T do here
 * because plain `has()` lookups are read-only by design. (LRU on read
 * would route both `has` and `add` through the recency refresh; we
 * specifically want FIFO-on-add semantics — once a task UID is seen
 * we never need to "freshen" it.)
 */
export class BoundedSeenSet {
  private readonly entries = new Map<string, true>();
  private readonly cap: number;

  constructor(cap: number) {
    if (!Number.isInteger(cap) || cap <= 0) {
      throw new Error(`BoundedSeenSet cap must be a positive integer, got ${String(cap)}`);
    }
    this.cap = cap;
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  add(key: string): void {
    if (this.entries.has(key)) return;
    this.entries.set(key, true);
    while (this.entries.size > this.cap) {
      // Map iteration order = insertion order; the first key is the
      // oldest. Single-step eviction; the loop guard is defensive
      // (cap can only be exceeded by exactly one entry per call).
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  get size(): number {
    return this.entries.size;
  }
}

async function main(): Promise<void> {
  const kc = loadKubeConfig();
  const customApi = makeCustomObjectsApi(kc);
  const batchApi = makeBatchApi(kc);
  const watchNamespace = normalizeOptionalEnv(process.env.KAGENT_WATCH_NAMESPACE);

  // Phase 3: KAGENT_NATS_URL toggles real NATS dispatcher; otherwise
  // we fall back to StubDispatcher (in-memory, useful for local
  // out-of-cluster operator testing without a NATS server).
  const natsUrl = process.env.KAGENT_NATS_URL;
  let dispatcher: Dispatcher;
  let capabilityRegistry: CapabilityRegistry;
  let onShutdownExtra: (() => Promise<void>) | undefined;

  if (typeof natsUrl === 'string' && natsUrl.length > 0) {
    console.log(`[kagent-operator] connecting NATS dispatcher → ${natsUrl}`);
    let sharedConnection: NatsConnection | undefined;
    const getConnection = async (): Promise<NatsConnection> => {
      if (sharedConnection === undefined) {
        sharedConnection = await connect({ servers: natsUrl });
      }
      return sharedConnection;
    };
    dispatcher = new NatsDispatcher({
      connect: getConnection,
      // WS-F: wire JetStream's `Nats-Msg-Id` dedupe header. The
      // reconcile loop passes `task.metadata.uid` as `dedupeId` on
      // every publish; JetStream's per-stream `duplicate_window`
      // (default 2m) drops the second one when the operator
      // re-reconciles after a mid-flight crash.
      headersFactory: () => natsHeaders(),
    });
    // CapabilityRegistry: Phase 3 ships the interface + stubs; the
    // NATS KV reader (NatsCapabilityRegistry) needs the agent-pod
    // heartbeat path (Phase 3 C4+). Until that lands, even the
    // NATS-enabled operator uses the stub registry — capability
    // resolution still fails gracefully with a clear error.
    capabilityRegistry = new StubCapabilityRegistry();
    onShutdownExtra = async (): Promise<void> => {
      if (sharedConnection !== undefined) {
        await sharedConnection.close();
      }
    };
  } else {
    console.log('[kagent-operator] no KAGENT_NATS_URL set — using StubDispatcher');
    dispatcher = new StubDispatcher();
    capabilityRegistry = new StubCapabilityRegistry();
  }

  const jobSpecOptions = buildJobSpecOptionsFromEnv();
  const capabilitiesEnabled = process.env.KAGENT_CAPABILITIES_ENABLED === 'true';
  const capCa = capabilitiesEnabled ? await loadCapCa(process.env) : undefined;
  const capJwksUrl = normalizeOptionalEnv(process.env.KAGENT_CAP_JWKS_URL);
  const capJwtFile = normalizeOptionalEnv(process.env.KAGENT_CAP_JWT_FILE);
  const keyRotationEnabled = process.env.KAGENT_KEYROTATION_ENABLED === 'true';
  const capTtlPolicy = keyRotationEnabled ? resolveCapTtlPolicyFromEnv(process.env) : undefined;
  if (capCa !== undefined) {
    console.log(
      `[kagent-operator] capability issuer ENABLED (kid=${capCa.kid}, issuer=${capCa.issuer})`,
    );
  } else {
    console.log(
      '[kagent-operator] capability issuer disabled (set KAGENT_CAPABILITIES_ENABLED=true to mint per-task caps)',
    );
  }

  // Phase 4.x — Job/Pod failure watcher. The agent-pod owns success-
  // path status writeback; this watcher closes the loop on failures
  // the pod can't report (image pull, OOMKill, unschedulable, etc).
  // Built early so it's also available to the WS-I cycle-event emitter
  // wired into ReconcileDeps below.
  const coreApi = kc.makeApiClient(CoreV1Api);

  // WS-I — informer-cache plumbing for parent re-aggregate. The
  // informer doesn't exist yet (we need the handler first, which needs
  // deps, which closes over these callbacks). A mutable ref-object
  // breaks the cycle: the closures read `informerRef.current`, which
  // we populate just below the `createAgentTaskInformer` call. Until
  // then the callbacks return empty/undefined, matching the desired
  // "informer hasn't synced yet" semantics
  // (`reconcileParentFromChildEvent` falls back gracefully).
  const informerRef: { current: AgentTaskInformerWithCache | undefined } = {
    current: undefined,
  };

  const listChildrenForParent = (parentUid: string, namespace: string): readonly AgentTask[] => {
    const informer = informerRef.current;
    if (informer === undefined) return [];
    return informer
      .list(namespace)
      .filter((t) => t.metadata.labels?.[PARENT_TASK_UID_LABEL] === parentUid);
  };
  const getTaskByUid = (uid: string): AgentTask | undefined => {
    const informer = informerRef.current;
    if (informer === undefined) return undefined;
    // Cache is per-namespace; pass undefined to walk the full cluster
    // view (the operator's informer is either namespaced or
    // cluster-wide based on `watchNamespace`, so list(undefined)
    // returns whatever the informer is configured to see).
    for (const t of informer.list()) {
      if (t.metadata.uid === uid) return t;
    }
    return undefined;
  };
  const emitCycleEvent = async (
    parent: { readonly name: string; readonly namespace: string; readonly uid: string },
    cycle: readonly string[],
  ): Promise<void> => {
    // K8s v1 Event — surfaces via `kubectl describe agenttask <name>`
    // and Workbench TaskDetail. Reason `AgentTaskCycleDetected` is
    // matched by ops dashboards / alerting.
    const ts = new Date();
    const event: CoreV1Event = {
      apiVersion: 'v1',
      kind: 'Event',
      metadata: {
        // Generate a unique name per cycle detection — the apiserver
        // dedupes events with the same involvedObject + reason +
        // message via `count`, but a unique metadata.name keeps the
        // create call safe to retry.
        generateName: `${parent.name}-cycle-`,
        namespace: parent.namespace,
      },
      involvedObject: {
        apiVersion: 'kagent.knuteson.io/v1alpha1',
        kind: 'AgentTask',
        name: parent.name,
        namespace: parent.namespace,
        uid: parent.uid,
      },
      reason: 'AgentTaskCycleDetected',
      message: `Refused to project parent.status.children: cycle detected in parent chain (${cycle.join(' → ')})`,
      type: 'Warning',
      source: { component: 'kagent-operator' },
      // V1MicroTime extends Date and adds nothing structurally, so a
      // plain Date is assignable to both the eventTime (V1MicroTime)
      // and *Timestamp (Date) fields. The K8s API server serializes
      // them to ISO-8601 either way.
      eventTime: ts,
      reportingComponent: 'kagent-operator',
      reportingInstance: process.env.HOSTNAME ?? 'kagent-operator',
      action: 'SkipProjection',
      firstTimestamp: ts,
      lastTimestamp: ts,
      count: 1,
    };
    await coreApi.createNamespacedEvent({ namespace: parent.namespace, body: event });
  };

  // LLM-gateway bundle (spec §3.2). When admission control is on, the
  // dispatch path stops short of un-suspending the Job — the admission
  // reconciler (built below) takes over the un-suspend decision based
  // on per-(model, namespace) + per-Agent capacity. Default OFF for
  // backwards compatibility with installs that don't deploy the LLM
  // gateway sub-chart. The chart's `llmGateway.enabled=true` flips
  // KAGENT_ADMISSION_CONTROL_ENABLED on this deployment.
  const admissionControlEnabled = process.env.KAGENT_ADMISSION_CONTROL_ENABLED === 'true';

  // v0.1.9 — cluster-level depth cap. Sourced from
  // `KAGENT_AGENT_POD_MAX_DEPTH` (Helm value `agentPod.maxDepth`,
  // default 4). When set, admission refuses to un-suspend Jobs whose
  // KAGENT_TASK_DEPTH exceeds it AND marks the AgentTask Failed.
  // Defensive: malformed values fall back to undefined (= no cap),
  // matching the pre-v0.1.9 behavior so a broken Helm value can't
  // brick admission for the entire cluster.
  const agentPodMaxDepthRaw = process.env.KAGENT_AGENT_POD_MAX_DEPTH;
  const agentPodMaxDepthParsed =
    typeof agentPodMaxDepthRaw === 'string' && agentPodMaxDepthRaw.length > 0
      ? Number.parseInt(agentPodMaxDepthRaw, 10)
      : Number.NaN;
  const agentPodMaxDepth =
    Number.isInteger(agentPodMaxDepthParsed) && agentPodMaxDepthParsed >= 0
      ? agentPodMaxDepthParsed
      : undefined;

  // v0.2.0-typed-io — operator-local idempotency-key cache (24h TTL).
  // Process-local; the v0.3+ distributed-dedupe migration will swap
  // this for an etcd-backed implementation behind the same interface.
  const idempotencyCache = new IdempotencyCache();

  // === Wave 3 — Locality ===
  // NodeAffinity from Workspace placement (v0.4.4-locality, per
  // docs/WAVES.md §5.5). The pure helper `deriveNodeAffinity` lives in
  // `@kagent/locality-controller`; this wiring threads a sync lookup
  // callback over the operator's CoreV1 + CustomObjects clients via
  // a small write-through cache.
  //
  // v0.4.4 uses on-demand reads with a per-tick cache rather than
  // dedicated informers — the Workspace + PVC + PV reads are
  // bounded-O(workspaces-bound-on-this-task) per reconcile, and
  // dispatch is already an apiserver-bound path. Future revs add the
  // PVC/PV informers when the workspace count + dispatch rate make
  // the GETs material. Cache is bounded by-namespace + TTL.
  //
  // Speculative + circuit-breaker wiring lives below the deps block
  // (they hook into informer + status paths, not the reconciler).
  const localityEnabled = process.env.KAGENT_LOCALITY_ENABLED !== 'false';
  let deriveNodeAffinityCb: ReconcileDeps['deriveNodeAffinity'];
  if (localityEnabled) {
    const localityModule = await import('@kagent/locality-controller');
    // Per-process LRU-ish caches. Bounded indirectly by the cluster's
    // workspace + PVC + PV count. Reset on pod-pressure re-evaluation
    // (one-tick cache: see the manual `wsCache.clear()` invocations
    // higher in the dispatch loop). For v0.4.4 we don't reset — the
    // reads are idempotent and the cache resets on operator restart.
    const wsCache = new Map<string, unknown>();
    const pvcCache = new Map<string, unknown>();
    const pvCache = new Map<string, unknown>();
    // Best-effort sync wrapper. The reconciler's hot path is async,
    // but the affinity lookup runs at Job-build time (already async
    // due to the surrounding K8s I/O). We pre-warm by issuing the
    // GETs on a fire-and-forget Promise; the FIRST reconcile of a
    // task with a workspace input emits no affinity (cache miss) but
    // the next informer event picks up the warmed lookup. Acceptable
    // because admission re-evaluates on every Job + ModelEndpoint
    // event, so the affinity lands within one event-loop turn.
    const warm = (agent: import('./crds/index.js').Agent, task: AgentTask): void => {
      const ns = task.metadata.namespace ?? 'default';
      const inputs = agent.spec.inputs ?? [];
      const bindings = task.spec.inputs ?? [];
      for (const decl of inputs) {
        if (decl.kind !== 'workspace') continue;
        const binding = bindings.find((b) => b.name === decl.name);
        const from = binding?.from as { workspace?: unknown } | undefined;
        const wsName = typeof from?.workspace === 'string' ? from.workspace : undefined;
        if (wsName === undefined) continue;
        const key = `${ns}/${wsName}`;
        if (wsCache.has(key)) continue;
        // Issue async GETs — fire-and-forget. The next reconcile of
        // this task picks up the warm cache and emits the affinity.
        void (async () => {
          try {
            const wsObj: unknown = await customApi.getNamespacedCustomObject({
              group: 'kagent.knuteson.io',
              version: 'v1alpha1',
              namespace: ns,
              plural: 'workspaces',
              name: wsName,
            });
            wsCache.set(key, wsObj);
            // Resolve PVC name from status.
            const pvcName = (wsObj as { status?: { pvcName?: string } }).status?.pvcName;
            if (typeof pvcName === 'string' && pvcName.length > 0) {
              const pvcKey = `${ns}/${pvcName}`;
              if (!pvcCache.has(pvcKey)) {
                const pvc = await coreApi.readNamespacedPersistentVolumeClaim({
                  namespace: ns,
                  name: pvcName,
                });
                pvcCache.set(pvcKey, pvc);
                const pvName = pvc.spec?.volumeName;
                if (typeof pvName === 'string' && pvName.length > 0 && !pvCache.has(pvName)) {
                  const pv = await coreApi.readPersistentVolume({ name: pvName });
                  pvCache.set(pvName, pv);
                }
              }
            }
          } catch (err) {
            // 404 just means the object isn't there yet — leave cache
            // unset; next reconcile retries.
            console.debug(
              `[kagent-operator] locality: warm lookup for ${key} skipped:`,
              err instanceof Error ? err.message : err,
            );
          }
        })();
      }
    };
    deriveNodeAffinityCb = (agent, task) => {
      // Schedule the next-reconcile warm-up regardless of cache hit
      // so cache stays fresh against PVC/PV bind churn.
      warm(agent, task);
      try {
        const lookup = {
          workspace: (n: string, ns: string) =>
            wsCache.get(`${ns}/${n}`) as Parameters<
              typeof localityModule.deriveNodeAffinity
            >[2]['workspace'] extends (...args: never[]) => infer R
              ? R
              : never,
          pvc: (n: string, ns: string) =>
            pvcCache.get(`${ns}/${n}`) as Parameters<
              typeof localityModule.deriveNodeAffinity
            >[2]['pvc'] extends (...args: never[]) => infer R
              ? R
              : never,
          pv: (n: string) =>
            pvCache.get(n) as Parameters<
              typeof localityModule.deriveNodeAffinity
            >[2]['pv'] extends (...args: never[]) => infer R
              ? R
              : never,
        };
        return localityModule.deriveNodeAffinity(agent, task, lookup);
      } catch (err) {
        console.warn('[kagent-operator] locality: deriveNodeAffinity raised (skipping):', err);
        return undefined;
      }
    };
    console.log(
      '[kagent-operator] locality: NodeAffinity derivation ENABLED (set KAGENT_LOCALITY_ENABLED=false to disable)',
    );
  } else {
    console.log(
      '[kagent-operator] locality: NodeAffinity derivation disabled (KAGENT_LOCALITY_ENABLED=false)',
    );
  }

  const defaultTenantName = normalizeOptionalEnv(process.env.KAGENT_TENANCY_DEFAULT_TENANT);
  let tenantControllerHandle: import('./tenant-controller.js').TenantControllerHandle | undefined;
  const resolveTenantForTask: ReconcileDeps['resolveTenantForTask'] = (task, agent) => {
    const tenantName =
      task.metadata.labels?.[TENANT_LABEL] ??
      agent.metadata.labels?.[TENANT_LABEL] ??
      defaultTenantName;
    if (tenantName === undefined || tenantName.length === 0) return undefined;
    return tenantControllerHandle?.lookupTenant(tenantName);
  };

  const capabilityAuditHolder: {
    emitCapabilityMinted?: NonNullable<ReconcileDeps['emitCapabilityMinted']>;
    emitKeyrotationCapMintedWithTtl?: NonNullable<ReconcileDeps['emitKeyrotationCapMintedWithTtl']>;
  } = {};

  // Phase 1 / DISP-02 — disposition.proposal_rejected publisher
  // holder. Same mutable-holder pattern as capabilityAuditHolder: the
  // ReconcileDeps object is constructed BEFORE the audit publisher
  // init below, so the cap-issuer's narrowing step reads through this
  // holder. While the publisher is unconfigured the publish closure
  // is a no-op and narrowing rejections are still recorded on
  // MintCapForTaskResult.dispositionRejections.
  const dispositionAuditHolder: { publisher?: AuditPublisher } = {};

  // Phase 5 P4 — `parent.children_aggregated` audit hook. Same
  // mutable-holder pattern as `capabilityAuditHolder` /
  // `supervisionAuditHolder`: the deps object is built BEFORE the
  // audit publisher init below, so the dispatch-time hook reads
  // through the holder. While the publisher is unconfigured the
  // holder's field stays undefined and the emission no-ops.
  const parentChildrenAggregatedAuditHolder: {
    emit?: NonNullable<ReconcileDeps['emitParentChildrenAggregated']>;
  } = {};

  // WBD-OP-1 (W3-Operator) — AgentWorkflow controller's `auditEmit`
  // dep was declared optional and the production callsite at
  // `buildAgentWorkflowController({...})` did not pass it. Tests
  // injected it; production silently no-op'd `workflow.started` /
  // `workflow.event_subscription_pending`. Same mutable-holder
  // pattern as the other audit fan-outs — the closure threaded into
  // `buildAgentWorkflowController` reads through the holder, which
  // the audit-publisher init populates once NATS is reachable.
  const workflowAuditHolder: { emit?: import('./agent-workflow-controller.js').WorkflowAuditEmit } =
    {};

  const deps: ReconcileDeps = {
    customApi,
    batchApi,
    coreApi,
    dispatcher,
    capabilityRegistry,
    listChildrenForParent,
    getTaskByUid,
    emitCycleEvent,
    admissionControlEnabled,
    idempotencyCache,
    ...(Object.keys(jobSpecOptions).length > 0 && { jobSpecOptions }),
    ...(deriveNodeAffinityCb !== undefined && { deriveNodeAffinity: deriveNodeAffinityCb }),
    ...(capCa !== undefined && { capCa }),
    ...(capJwksUrl !== undefined && { capJwksUrl }),
    ...(capJwtFile !== undefined && { capJwtFile }),
    ...(capTtlPolicy !== undefined && { capTtlPolicy }),
    resolveTenantForTask,
    emitCapabilityMinted: async (fields) => {
      await capabilityAuditHolder.emitCapabilityMinted?.(fields);
    },
    emitKeyrotationCapMintedWithTtl: async (fields) => {
      await capabilityAuditHolder.emitKeyrotationCapMintedWithTtl?.(fields);
    },
    emitParentChildrenAggregated: async (fields) => {
      await parentChildrenAggregatedAuditHolder.emit?.(fields);
    },
    // Phase 1 / DISP-02 — disposition.proposal_rejected publisher.
    // Reads through dispositionAuditHolder so deps construction can
    // precede AuditPublisher connect. While the holder is empty, the
    // publish call is a no-op (best-effort audit contract).
    dispositionAuditPublisher: {
      publish: async (event) => {
        await dispositionAuditHolder.publisher?.publish(event);
      },
    },
  };

  // === Wave 2 — Supervision ===
  // Wire the supervision router with a mutable audit-hooks holder so
  // the handler can be constructed BEFORE the audit publisher
  // (the informer construction depends on the handler; the audit
  // publisher init order stays where it is). The audit init below
  // populates `supervisionAuditHolder.hooks` once the publisher is
  // connected; until then, the router's audit emissions no-op
  // gracefully (publisher not configured).
  // M22 — shared agent-name resolver for verifier + supervision audit
  // emissions. Returns the resolved Agent name for capability-targeted
  // tasks (so audit fields no longer collapse to '' when a task uses
  // `targetCapability`). Best-effort: errors propagate to the caller's
  // try/catch wrapper which falls back to `task.spec.targetAgent ?? ''`.
  const resolveAgentNameForTask = async (
    task: import('./crds/index.js').AgentTask,
  ): Promise<string | undefined> => {
    if (typeof task.spec.targetAgent === 'string' && task.spec.targetAgent.length > 0) {
      return task.spec.targetAgent;
    }
    if (typeof task.spec.targetCapability === 'string' && task.spec.targetCapability.length > 0) {
      const resolved = await capabilityRegistry.resolveCapability(task.spec.targetCapability);
      return resolved ?? undefined;
    }
    return undefined;
  };

  // C1-SIB-1 — Agent informer cache reader holder. The admissionWiring
  // is constructed below (gated on admissionControlEnabled), and the
  // supervision-router-deps are constructed BEFORE the wiring exists,
  // so we plumb a mutable holder. When admission wiring is built, it
  // populates `agentCacheHolder.get`; supervision-router reads through
  // the closure on every call. While the holder is unset (admission
  // disabled, or before wiring start), `fetchAgent` falls through to
  // the direct API call (legacy path stays correct).
  const agentCacheHolder: {
    get?: (namespace: string, name: string) => Agent | undefined;
  } = {};

  const supervisionAuditHolder: { hooks?: SupervisionAuditHooks } = {};
  const supervisionRouterDeps: SupervisionRouterDeps = {
    customApi,
    listChildrenForParent,
    // M2 — informer-cache reader for parent + UID lookups. Production
    // wiring threads the same closure that already feeds
    // `reconcileParentFromChildEvent`; the supervision router's
    // `fetchParentTask` and `fetchTaskByUid` consult this before
    // falling back to the unbounded LIST.
    getTaskByUid,
    // C1-SIB-1 — Agent informer cache reader. Threaded through a
    // mutable holder because admission wiring (which owns the Agent
    // informer) is constructed AFTER this deps object. When wired,
    // `fetchAgent` short-circuits the direct API call.
    getAgentByName: (namespace, name) => agentCacheHolder.get?.(namespace, name),
    // M22 — capability-targeted infra-fault audits no longer stamp ''.
    resolveAgentName: resolveAgentNameForTask,
    terminateJobForTask: async (
      task: import('./crds/index.js').AgentTask,
      reason: string,
    ): Promise<void> => {
      const namespace = task.metadata.namespace ?? 'default';
      const jobName = jobNameForTask(task);
      try {
        await batchApi.deleteNamespacedJob({
          namespace,
          name: jobName,
          propagationPolicy: 'Foreground',
        });
        console.log(
          `[kagent-operator] supervision: deleted Job ${namespace}/${jobName} for AgentTask ${task.metadata.name ?? '(no-name)'} (${reason})`,
        );
      } catch (err) {
        if (isK8sNotFound(err)) return;
        throw err;
      }
    },
    get audit(): SupervisionAuditHooks | undefined {
      return supervisionAuditHolder.hooks;
    },
  } as SupervisionRouterDeps;
  const supervisionEnabled = process.env.KAGENT_SUPERVISION_ENABLED !== 'false';
  const supervisionHandlerDeps: SupervisionHandlerDeps = {
    enabled: supervisionEnabled,
    router: supervisionRouterDeps,
  };

  // === Wave 3 — Blackboard ===
  // v0.4.1-blackboard. Provision the per-task-tree NATS KV bucket
  // manager when KAGENT_NATS_URL is set (we re-use the same NATS
  // server the dispatcher / audit stream / capability registry use).
  // Default OFF when KAGENT_BLACKBOARD_ENABLED=false (Helm value
  // `blackboard.enabled=true` is the on-switch). Best-effort wiring:
  // any boot-time NATS error logs warning + leaves the manager
  // undefined → blackboard handler no-ops on every event.
  let blackboardHandlerDeps: BlackboardHandlerDeps | undefined;
  const blackboardEnabled = process.env.KAGENT_BLACKBOARD_ENABLED !== 'false';
  if (blackboardEnabled && typeof natsUrl === 'string' && natsUrl.length > 0) {
    try {
      const { BlackboardBucketManager } = await import('@kagent/blackboard');
      const lazyConnect = async (): Promise<NatsConnection> => {
        return await connect({ servers: natsUrl });
      };
      // Lazy NATS connection for the bucket manager. We don't share
      // the operator's main `sharedConnection` here because the
      // dispatcher's connection lifetime is dispatch-scoped; bucket
      // ops need a stable handle. Wired as a thin adapter over
      // `views`. Best-effort: any failure throws on first use, the
      // handler logs + continues.
      let viewsCache: { kv: (name: string, opts: unknown) => Promise<unknown> } | undefined;
      const views = {
        kv: async (
          name: string,
          opts: { ttl: number; maxValueSize: number; max_bytes: number; history: number },
        ) => {
          if (viewsCache === undefined) {
            const nc = await lazyConnect();
            const js = nc.jetstream();
            viewsCache = js.views as unknown as {
              kv: (name: string, opts: unknown) => Promise<unknown>;
            };
          }
          return (await viewsCache.kv(name, opts)) as { destroy(): Promise<boolean> };
        },
      };
      const manager = new BlackboardBucketManager({
        views,
        // Audit hook: emit a structured log line on every bucket
        // destroy so operators can spot GC events. The full audit
        // event type (`blackboard.gc`) is reserved for a follow-up
        // (audit-events catalog needs a SemVer-minor bump to add the
        // type literal); for v0.4.1 we surface the GC via stdout.
        onDestroyed: ({ rootUid, bucketName }) => {
          console.log(`[kagent-operator/blackboard.gc] bucket=${bucketName} rootUid=${rootUid}`);
        },
      });
      blackboardHandlerDeps = {
        enabled: true,
        manager,
      };
      console.log('[kagent-operator] Blackboard bucket manager ENABLED (Wave 3)');
    } catch (err) {
      console.warn(
        `[kagent-operator] Blackboard bucket manager DISABLED — boot failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  } else {
    console.log(
      `[kagent-operator] Blackboard bucket manager disabled (KAGENT_BLACKBOARD_ENABLED=${String(blackboardEnabled)}, KAGENT_NATS_URL=${typeof natsUrl === 'string' && natsUrl.length > 0 ? 'set' : 'unset'})`,
    );
  }

  // === v0.1.7-rig.2 — Substrate verifier reconciler ===
  // Default OFF; flipped on by chart's `verifier.enabled=true`. Two
  // dispatch paths supported:
  //   - `verifyContract.scriptRef` → spawn one-shot Job (operator-side)
  //   - `verifyContract.llmJudgePromptRef` → gateway POST
  // Audit hooks land via the same mutable-holder pattern used for
  // capability-minted / supervision / parent.children_aggregated:
  // the hooks population happens after the audit publisher's lazy
  // connect, so events emitted before that no-op safely.
  let verifierHandlerDeps: VerifierHandlerDeps | undefined;
  const verifierEnabled = process.env.KAGENT_VERIFIER_ENABLED === 'true';
  const verifierAuditHolder: { hooks?: VerifierAuditHooks } = {};
  if (verifierEnabled) {
    // Operator-side Langfuse fetcher — same v2 prompt API the agent-pod
    // uses (`packages/agent-pod/src/main.ts:buildLangfusePromptFetcher`).
    // Inlined here rather than importing the agent-pod package because
    // the operator's runtime image does NOT bundle agent-pod's chat
    // client (would balloon the operator container with otel /
    // openai-compat / agent-loop deps just for a prompt GET).
    const langfuseFetcher = buildLangfusePromptFetcherForOperator(process.env);

    const verifierAuditFanout: VerifierAuditHooks = {
      emitVerifierStarted: async (fields) => {
        await verifierAuditHolder.hooks?.emitVerifierStarted(fields);
      },
      emitVerifierCompleted: async (fields) => {
        await verifierAuditHolder.hooks?.emitVerifierCompleted(fields);
      },
      emitVerifierFailed: async (fields) => {
        await verifierAuditHolder.hooks?.emitVerifierFailed(fields);
      },
    };
    const verifierReconciler: VerifierReconciler = buildVerifierReconciler({
      customApi,
      batchApi,
      coreApi,
      ...(langfuseFetcher !== undefined && { fetchPrompt: langfuseFetcher }),
      ...(typeof process.env.KAGENT_LLM_GATEWAY_BASE_URL === 'string' && {
        gatewayBaseUrl: process.env.KAGENT_LLM_GATEWAY_BASE_URL,
      }),
      ...(typeof process.env.KAGENT_LLM_GATEWAY_API_KEY === 'string' && {
        gatewayApiKey: process.env.KAGENT_LLM_GATEWAY_API_KEY,
      }),
      ...(typeof process.env.KAGENT_VERIFIER_DEFAULT_MODEL === 'string' &&
        process.env.KAGENT_VERIFIER_DEFAULT_MODEL.length > 0 && {
          defaultModel: process.env.KAGENT_VERIFIER_DEFAULT_MODEL,
        }),
      ...(typeof process.env.KAGENT_VERIFIER_SCRIPT_IMAGE === 'string' &&
        process.env.KAGENT_VERIFIER_SCRIPT_IMAGE.length > 0 && {
          scriptImage: process.env.KAGENT_VERIFIER_SCRIPT_IMAGE,
        }),
      // M22 — capability-targeted task verifier audits no longer stamp
      // an empty agentName.
      resolveAgentName: resolveAgentNameForTask,
      audit: verifierAuditFanout,
    });
    verifierHandlerDeps = { enabled: true, reconciler: verifierReconciler };
    console.log('[kagent-operator] verifier reconciler ENABLED (script + llmJudge)');
  } else {
    console.log(
      '[kagent-operator] verifier reconciler disabled (set KAGENT_VERIFIER_ENABLED=true to enable)',
    );
  }

  // === M21 — substrate informer health ===
  // ONE tracker shared across the AgentTask + Job + Pod informers; each
  // informer's onAdd/onUpdate/onDelete + onError feeds it. The
  // `/healthz` endpoint flips to 503 if no event has fired in 5
  // minutes (configurable via `KAGENT_INFORMER_FRESHNESS_MAX_MS`).
  const informerFreshnessMaxMs = (() => {
    const raw = process.env.KAGENT_INFORMER_FRESHNESS_MAX_MS;
    if (typeof raw !== 'string' || raw.length === 0) return undefined;
    const n = Number.parseInt(raw, 10);
    return Number.isInteger(n) && n > 0 ? n : undefined;
  })();
  const healthzPort = (() => {
    const raw = process.env.KAGENT_HEALTHZ_PORT;
    if (typeof raw !== 'string' || raw.length === 0) return undefined;
    const n = Number.parseInt(raw, 10);
    return Number.isInteger(n) && n > 0 && n < 65_536 ? n : undefined;
  })();
  const informerHealth = createInformerHealth();

  const handler = buildHandler(
    deps,
    supervisionHandlerDeps,
    blackboardHandlerDeps,
    verifierHandlerDeps,
    informerHealth,
  );
  // Single informer-opts object reused for both the AgentTask and the
  // Job/Pod informers — keeps the namespace toggle in lockstep so a
  // misconfiguration can't scope one watch but not the other.
  const informerOpts: { namespace?: string } =
    watchNamespace !== undefined ? { namespace: watchNamespace } : {};
  // Forward-reference assignment: the closures above capture
  // `informerRef` so the cache lookups work as soon as the informer
  // is constructed.
  const informer = createAgentTaskInformer(kc, customApi, handler, informerOpts);
  informerRef.current = informer;
  const jobListFn = async (): Promise<V1JobList> => {
    return watchNamespace !== undefined
      ? await batchApi.listNamespacedJob({
          namespace: watchNamespace,
          labelSelector: 'kagent.knuteson.io/managed-by=kagent-operator',
        })
      : await batchApi.listJobForAllNamespaces({
          labelSelector: 'kagent.knuteson.io/managed-by=kagent-operator',
        });
  };
  const surfaceFailure = async (
    ref: { namespace: string; name: string },
    failure: { reason: string; message: string; source: 'job' | 'pod' },
  ): Promise<void> => {
    try {
      const action = await markAgentTaskFailedFromExternal(ref, failure, { customApi });
      if (action.kind === 'marked-failed') {
        console.log(
          `[kagent-operator] marked Failed ${ref.namespace}/${ref.name} ` +
            `(was ${action.previousPhase}) due to ${failure.source}/${failure.reason}: ${failure.message}`,
        );
      }
    } catch (err) {
      console.error(`[kagent-operator] failed to mark ${ref.namespace}/${ref.name} Failed:`, err);
    }
  };
  const jobPodInformer = createJobPodInformer(
    kc,
    coreApi,
    jobListFn,
    {
      async onJob(job: V1Job): Promise<void> {
        informerHealth.recordEvent('job');
        await routeJobEventToFailureSurface(job, surfaceFailure);
      },
      async onPod(pod: V1Pod): Promise<void> {
        informerHealth.recordEvent('pod');
        const ref = parentTaskRef(pod);
        if (ref === null) return;
        const verdict = detectPodFailure(pod);
        if (verdict !== null) await surfaceFailure(ref, verdict);
      },
      onError(err) {
        // M21 — same `substrate.informer_error` emission as the
        // AgentTask informer; the `source` field distinguishes whether
        // the watch error came from the Job or Pod path (currently
        // collapsed into "job-pod" because the pair shares a single
        // handler — a future refactor can split them).
        informerHealth.recordError('job-pod', err);
        console.error('[kagent-operator] job/pod watch error:', err);
      },
    },
    informerOpts,
  );

  // Wave 0 sub-team Audit (v0.1.15-audit-stream). When the chart's
  // `audit.enabled=true` (default) sets KAGENT_AUDIT_NATS_URL on this
  // deployment, construct the AuditPublisher and connect lazily. The
  // publisher's best-effort contract means an unreachable NATS does
  // NOT break the operator — `connect()` logs a warning and individual
  // `publish()` calls warn-and-no-op until the URL becomes reachable.
  //
  // The audit stream itself is provisioned by the chart's
  // post-install/post-upgrade Helm hook
  // (`templates/audit-stream.yaml`); the operator just publishes onto
  // `audit.task.admitted` (the proof-of-life emission). Other emission
  // sites land in subsequent commits per docs/WAVES.md §2.5.
  const auditNatsUrl = normalizeOptionalEnv(process.env.KAGENT_AUDIT_NATS_URL);
  const auditSource = `kagent.knuteson.io/operator`;
  let auditPublisher: AuditPublisher | undefined;
  let emitTaskAdmitted: EmitTaskAdmittedFn | undefined;
  if (auditNatsUrl !== undefined) {
    auditPublisher = new AuditPublisher({ source: auditSource });
    // connect() is best-effort; do NOT block boot on it.
    void auditPublisher.connect(auditNatsUrl);
    const publisher = auditPublisher;
    emitTaskAdmitted = async (fields) => {
      const event = makeEvent({
        type: TASK_ADMITTED,
        source: auditSource,
        subject: `AgentTask/${fields.taskNamespace}/${fields.taskName}`,
        data: {
          taskUid: fields.taskUid,
          taskNamespace: fields.taskNamespace,
          taskName: fields.taskName,
          agentName: fields.agentName,
          model: fields.model,
          decision: 'admitted',
        },
      });
      await publisher.publish(event);
    };
    console.log(
      `[kagent-operator] audit publisher configured → ${auditNatsUrl} (best-effort, non-critical)`,
    );

    // === Wave 2 — Supervision ===
    // Wire supervision audit hooks against the same publisher.
    // Pre-supervision events are NOT emitted until this point — the
    // mutable holder pattern lets the handler / router stay
    // referentially stable while the publisher comes online lazily.
    supervisionAuditHolder.hooks = {
      emitSupervisionApplied: async (fields: SupervisionAppliedFields) => {
        const event = makeEvent({
          type: SUPERVISION_APPLIED,
          source: auditSource,
          subject: `AgentTask/${fields.parentTaskNamespace}/${fields.parentTaskName ?? '(no-name)'}`,
          data: {
            parentTaskUid: fields.parentTaskUid,
            parentTaskNamespace: fields.parentTaskNamespace,
            parentTaskName: fields.parentTaskName,
            agentName: fields.agentName,
            strategy: fields.strategy,
            action: fields.action,
            failedTaskUid: fields.failedTaskUid,
            failureReason: fields.failureReason,
            targets: fields.targets,
            reason: fields.reason,
          },
        });
        await publisher.publish(event);
      },
      emitSupervisionRestartLimitExceeded: async (
        fields: SupervisionRestartLimitExceededFields,
      ) => {
        const event = makeEvent({
          type: SUPERVISION_RESTART_LIMIT_EXCEEDED,
          source: auditSource,
          subject: `AgentTask/${fields.taskNamespace}/${fields.taskName}`,
          data: {
            taskUid: fields.taskUid,
            taskNamespace: fields.taskNamespace,
            taskName: fields.taskName,
            agentName: fields.agentName,
            restartCount: fields.restartCount,
            maxRestarts: fields.maxRestarts,
          },
        });
        await publisher.publish(event);
      },
      emitInfraFault: async (fields: InfraFaultFields) => {
        const event = makeEvent({
          type: INFRA_FAULT_OBSERVED,
          source: auditSource,
          subject: `AgentTask/${fields.taskNamespace}/${fields.taskName}`,
          data: {
            taskUid: fields.taskUid,
            taskNamespace: fields.taskNamespace,
            taskName: fields.taskName,
            agentName: fields.agentName,
            source: fields.source,
            reason: fields.reason,
            message: fields.message,
          },
        });
        await publisher.publish(event);
      },
    };

    capabilityAuditHolder.emitCapabilityMinted = async (fields) => {
      const event = makeEvent({
        type: CAPABILITY_MINTED,
        source: auditSource,
        subject: `AgentTask/${fields.taskNamespace}/${fields.taskName}`,
        data: fields,
      });
      await publisher.publish(event);
    };

    // Phase 1 / DISP-02 — wire the disposition publisher onto the
    // shared AuditPublisher. cap-issuer reads through the holder so
    // disposition.proposal_rejected events flow onto the same audit
    // stream as capability.minted / task.admitted / etc.
    dispositionAuditHolder.publisher = publisher;
    capabilityAuditHolder.emitKeyrotationCapMintedWithTtl = async (fields) => {
      const event = makeEvent({
        type: KEYROTATION_CAP_MINTED_WITH_TTL,
        source: auditSource,
        subject:
          fields.taskNamespace !== undefined && fields.taskName !== undefined
            ? `AgentTask/${fields.taskNamespace}/${fields.taskName}`
            : `AgentTask/${fields.taskUid ?? 'unknown'}`,
        data: fields,
      });
      await publisher.publish(event);
    };

    // Phase 5 P4 wire-up — `parent.children_aggregated`. Same
    // best-effort contract as the other audit hooks: publish failures
    // are swallowed by the publisher; the reconcile path catches
    // synchronous throws from this closure as well.
    parentChildrenAggregatedAuditHolder.emit = async (fields) => {
      const event = makeEvent({
        type: PARENT_CHILDREN_AGGREGATED,
        source: auditSource,
        subject: `AgentTask/${fields.parentTaskNamespace}/${fields.parentTaskName}`,
        data: {
          parentTaskUid: fields.parentTaskUid,
          parentTaskNamespace: fields.parentTaskNamespace,
          parentTaskName: fields.parentTaskName,
          aggregatePhase: fields.aggregatePhase,
          before: fields.before,
          after: fields.after,
          triggeredBy: fields.triggeredBy,
        },
      });
      await publisher.publish(event);
    };

    // === v0.1.7-rig.2 — Substrate verifier audit ===
    // Three-event lifecycle (started / completed / failed). Best-effort
    // contract identical to the other audit hooks; the verifier
    // reconciler catches synchronous throws from these closures too.
    verifierAuditHolder.hooks = {
      emitVerifierStarted: async (fields) => {
        const event = makeEvent({
          type: VERIFIER_STARTED,
          source: auditSource,
          subject: `AgentTask/${fields.taskNamespace}/${fields.taskName}`,
          data: {
            taskUid: fields.taskUid,
            taskNamespace: fields.taskNamespace,
            taskName: fields.taskName,
            agentName: fields.agentName,
            mode: fields.mode,
            judgeRef: fields.judgeRef,
          },
        });
        await publisher.publish(event);
      },
      emitVerifierCompleted: async (fields) => {
        const event = makeEvent({
          type: VERIFIER_COMPLETED,
          source: auditSource,
          subject: `AgentTask/${fields.taskNamespace}/${fields.taskName}`,
          data: {
            taskUid: fields.taskUid,
            taskNamespace: fields.taskNamespace,
            taskName: fields.taskName,
            agentName: fields.agentName,
            mode: fields.mode,
            judgeRef: fields.judgeRef,
            durationMs: fields.durationMs,
          },
        });
        await publisher.publish(event);
      },
      emitVerifierFailed: async (fields) => {
        const event = makeEvent({
          type: VERIFIER_FAILED,
          source: auditSource,
          subject: `AgentTask/${fields.taskNamespace}/${fields.taskName}`,
          data: {
            taskUid: fields.taskUid,
            taskNamespace: fields.taskNamespace,
            taskName: fields.taskName,
            agentName: fields.agentName,
            mode: fields.mode,
            judgeRef: fields.judgeRef,
            durationMs: fields.durationMs,
            reason: fields.reason,
          },
        });
        await publisher.publish(event);
      },
    };

    // WBD-OP-1 — AgentWorkflow controller's audit emit. The controller
    // (`agent-workflow-controller.ts:517,519`) calls `deps.auditEmit?.('started', ...)`
    // and `deps.auditEmit?.('event_subscription_pending', ...)` but the
    // production callsite at `buildAgentWorkflowController({...})` did
    // not pass the dep — so both events silently no-op'd. The closure
    // below maps the controller's loose `(type, payload)` signature
    // onto the typed CloudEvents union published on `audit.workflow.*`.
    //
    // Some catalog fields (invocationId, handler, stepCount, etc.) are
    // Restate-runtime concepts the operator-side controller does not
    // have at deployment-creation time — those are stamped as empty
    // strings / 0. Wave 3 Workflows lights the runtime-side emissions
    // (with full data) up; this wiring only covers the operator-side
    // events.
    workflowAuditHolder.emit = (type, payload): void => {
      const wfName =
        typeof payload.workflow === 'string'
          ? payload.workflow
          : typeof payload.workflowName === 'string'
            ? payload.workflowName
            : '';
      const wfNamespace =
        typeof payload.workflowNamespace === 'string'
          ? payload.workflowNamespace
          : (watchNamespace ?? 'default');
      const subject = `AgentWorkflow/${wfNamespace}/${wfName}`;
      const invocationId = typeof payload.invocationId === 'string' ? payload.invocationId : '';
      try {
        if (type === 'started') {
          const event = makeEvent({
            type: WORKFLOW_STARTED,
            source: auditSource,
            subject,
            data: {
              workflowName: wfName,
              workflowNamespace: wfNamespace,
              invocationId,
              handler: typeof payload.handler === 'string' ? payload.handler : '',
              capabilityId:
                typeof payload.capabilityId === 'string' ? payload.capabilityId : undefined,
            },
          });
          void publisher.publish(event);
          return;
        }
        if (type === 'event_subscription_pending') {
          const topic = typeof payload.topic === 'string' ? payload.topic : '';
          const event = makeEvent({
            type: WORKFLOW_EVENT_SUBSCRIPTION_PENDING,
            source: auditSource,
            subject,
            data: {
              workflowName: wfName,
              workflowNamespace: wfNamespace,
              topic,
            },
          });
          void publisher.publish(event);
          return;
        }
        if (type === 'step.completed') {
          const event = makeEvent({
            type: WORKFLOW_STEP_COMPLETED,
            source: auditSource,
            subject,
            data: {
              workflowName: wfName,
              workflowNamespace: wfNamespace,
              invocationId,
              stepName: typeof payload.stepName === 'string' ? payload.stepName : '',
              stepKind: typeof payload.stepKind === 'string' ? payload.stepKind : '',
              taskUid: typeof payload.taskUid === 'string' ? payload.taskUid : undefined,
            },
          });
          void publisher.publish(event);
          return;
        }
        if (type === 'completed') {
          const event = makeEvent({
            type: WORKFLOW_COMPLETED,
            source: auditSource,
            subject,
            data: {
              workflowName: wfName,
              workflowNamespace: wfNamespace,
              invocationId,
              stepCount: typeof payload.stepCount === 'number' ? payload.stepCount : 0,
            },
          });
          void publisher.publish(event);
          return;
        }
        if (type === 'failed') {
          const event = makeEvent({
            type: WORKFLOW_FAILED,
            source: auditSource,
            subject,
            data: {
              workflowName: wfName,
              workflowNamespace: wfNamespace,
              invocationId,
              reason: typeof payload.reason === 'string' ? payload.reason : '',
              message: typeof payload.message === 'string' ? payload.message : '',
            },
          });
          void publisher.publish(event);
        }
      } catch (err) {
        console.warn(
          `[kagent-operator] workflowAudit emit raised for type=${type}:`,
          err instanceof Error ? err.message : err,
        );
      }
    };
  } else {
    console.log(
      '[kagent-operator] no KAGENT_AUDIT_NATS_URL set — audit emission disabled (set audit.enabled=true in chart values)',
    );
  }

  // LLM-gateway bundle (spec §3.2). When admission control is enabled
  // we boot three additional informers (Job + ModelEndpoint + Agent),
  // construct the admission reconciler, and wire event subscriptions.
  // When disabled, none of the below runs — preserving today's
  // dispatch path with zero new K8s watches.
  //
  // Why a separate Job informer (vs. reusing `jobPodInformer`):
  //   - The existing one is private inside `createJobPodInformer`; it
  //     doesn't expose the cache.list() we need for capacity counting.
  //   - The two have different responsibilities — failure detection
  //     vs. admission scheduling — and decoupling lets either be
  //     restarted independently.
  //   - Both use the same `managed-by` label selector so the watch
  //     stream is identical. K8s watch is push, not pull, so an
  //     "extra" informer is one extra HTTP/2 stream + memory-cached
  //     copy of the same Jobs list — cheap.
  const admissionWiring = admissionControlEnabled
    ? buildAdmissionWiring({
        kc,
        batchApi,
        coreApi,
        customApi,
        watchNamespace,
        ...(emitTaskAdmitted !== undefined && { emitAudit: emitTaskAdmitted }),
        ...(agentPodMaxDepth !== undefined && { maxDepth: agentPodMaxDepth }),
      })
    : undefined;

  // C1-SIB-1 — Once admission wiring exists, populate the holder so
  // supervision-router's fetchAgent short-circuits via the informer
  // cache instead of issuing a direct API call per supervision
  // reconcile. When admission is disabled the holder stays unset and
  // the router falls through to the direct GET (legacy path).
  if (admissionWiring !== undefined) {
    agentCacheHolder.get = admissionWiring.getAgentByName;
  }

  // === M21 — substrate health server ===
  // Boot the `/healthz` + `/metrics` HTTP server before the informers
  // start, so an apiserver flap during boot is observable via the same
  // surface it'll be observable via at steady state.
  const substrateHealthServer = await startSubstrateHealthServer(informerHealth, {
    ...(healthzPort !== undefined && { port: healthzPort }),
    ...(informerFreshnessMaxMs !== undefined && { freshnessMaxMs: informerFreshnessMaxMs }),
  });

  // Graceful shutdown — stop the informer cleanly on SIGTERM/SIGINT
  // so K8s can drain the operator pod without orphaning the watch.
  const shutdown = async (signal: string): Promise<void> => {
    console.log(`[kagent-operator] ${signal} — stopping informers`);
    try {
      await informer.stop();
    } catch (err) {
      console.error('[kagent-operator] informer.stop() failed:', err);
    }
    try {
      await jobPodInformer.stop();
    } catch (err) {
      console.error('[kagent-operator] job/pod informer stop failed:', err);
    }
    if (substrateHealthServer !== undefined) {
      try {
        await substrateHealthServer.close();
      } catch (err) {
        console.error('[kagent-operator] substrate health server close failed:', err);
      }
    }
    if (admissionWiring !== undefined) {
      try {
        await admissionWiring.stop();
      } catch (err) {
        console.error('[kagent-operator] admission informer stop failed:', err);
      }
    }
    if (auditPublisher !== undefined) {
      try {
        await auditPublisher.close();
      } catch (err) {
        console.error('[kagent-operator] audit publisher close failed:', err);
      }
    }
    if (onShutdownExtra !== undefined) {
      try {
        await onShutdownExtra();
      } catch (err) {
        console.error('[kagent-operator] NATS shutdown failed:', err);
      }
    }
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  const scope = watchNamespace ?? 'all namespaces';
  let primaryInformersStarted = false;
  // Work that needs the AgentTask informer's first list (task-gc's backlog sweep).
  let afterPrimaryInformers: (() => void) | undefined;
  const startPrimaryInformers = async (): Promise<void> => {
    if (primaryInformersStarted) return;
    console.log(`[kagent-operator] starting informers on AgentTask + Job + Pod (${scope})`);
    await informer.start();
    // M4 — seed the IdempotencyCache from the informer's first-sync
    // snapshot. Walk every Completed AgentTask in the cache, derive the
    // (namespace, agentName, idempotencyKey) tuple, and `seed()` the
    // entry with the recorded outputs. Closes the operator-restart race
    // where a Completed task's idempotency entry was lost; the next
    // reconcile of a same-key task lands as `replay` instead of
    // re-dispatching the agent.
    seedIdempotencyCacheFromInformer(idempotencyCache, informerRef.current?.list() ?? []);
    await jobPodInformer.start();
    if (admissionWiring !== undefined) {
      await admissionWiring.start();
      console.log(
        `[kagent-operator] admission control ENABLED — Job + ModelEndpoint + Agent informers started`,
      );
    } else {
      console.log(
        '[kagent-operator] admission control disabled (set KAGENT_ADMISSION_CONTROL_ENABLED=true to enable)',
      );
    }
    primaryInformersStarted = true;
    afterPrimaryInformers?.();
    console.log('[kagent-operator] informers started');
  };
  if (process.env.KAGENT_TENANCY_ENABLED !== 'true') {
    await startPrimaryInformers();
  }

  // Wave 0 / sub-team Entry — KagentSchedule controller + HMAC webhook
  // receiver (see docs/WAVES.md §2.6). Default-OFF: when
  // KAGENT_TRIGGERS_ENABLED is anything other than `true` the schedule
  // informer + webhook port stay unbound, preserving today's surface.
  // The chart's `triggers.enabled=true` value flips both the env on
  // this deployment AND the Service/Ingress that fronts the webhook.
  //
  // Per-trigger HMAC secrets live in a single Secret named by env
  // (`KAGENT_TRIGGER_SECRETS_NAME`, default `kagent-trigger-secrets`)
  // in the operator's release namespace. The receiver's resolver reads
  // process.env keys prefixed `KAGENT_TRIGGER_SECRET_<id>` so the
  // chart's Deployment template can mount the Secret as envFrom or
  // explicit env (single source of truth for the trust boundary).
  if (process.env.KAGENT_TRIGGERS_ENABLED === 'true') {
    const triggers: TriggersBootstrapHandle = buildTriggersBootstrap({
      kc,
      customApi,
      ...(watchNamespace !== undefined && { watchNamespace }),
      resolveTriggerSecret: (id) => process.env[`KAGENT_TRIGGER_SECRET_${id.toUpperCase()}`],
    });
    await triggers.start();
    console.log('[kagent-operator] triggers (KagentSchedule + webhook) wired');
    const previousTriggersHook = onShutdownExtra;
    onShutdownExtra = async (): Promise<void> => {
      try {
        await triggers.stop();
      } catch (err) {
        console.error('[kagent-operator] triggers stop failed:', err);
      }
      if (previousTriggersHook !== undefined) await previousTriggersHook();
    };
  } else {
    console.log('[kagent-operator] triggers disabled (set KAGENT_TRIGGERS_ENABLED=true to enable)');
  }

  // Channel gateway — provider adapters POST normalized inbound turns
  // here; the gateway routes them through Channel/ChannelBinding policy
  // and materializes bounded AgentTasks with ChannelSession state.
  // Default-OFF and token-required because this is a write surface.
  if (process.env.KAGENT_CHANNEL_GATEWAY_ENABLED === 'true') {
    const token = process.env.KAGENT_CHANNEL_GATEWAY_TOKEN;
    if (typeof token !== 'string' || token.length === 0) {
      console.error(
        '[kagent-operator] channel gateway enabled but KAGENT_CHANNEL_GATEWAY_TOKEN is empty; gateway not started',
      );
    } else {
      const port = Number.parseInt(process.env.KAGENT_CHANNEL_GATEWAY_PORT ?? '8089', 10);
      const releaseNamespace = watchNamespace ?? process.env.KAGENT_RELEASE_NAMESPACE ?? 'default';
      const channelGateway = await startChannelGatewayServer(port, {
        namespace: releaseNamespace,
        store: buildKubernetesChannelControllerStore(customApi),
        authenticate: (req): boolean => {
          const header = req.headers['x-kagent-channel-token'];
          const bearer = req.headers.authorization;
          if (bearer === `Bearer ${token}`) return true;
          if (Array.isArray(header)) return header.includes(token);
          return header === token;
        },
      });
      if (channelGateway !== undefined) {
        console.log(
          `[kagent-operator] channel-gateway listening on :${String(port)} (namespace=${releaseNamespace})`,
        );
        const previous = onShutdownExtra;
        onShutdownExtra = async (): Promise<void> => {
          try {
            await channelGateway.close();
          } catch (err) {
            console.error('[kagent-operator] channel-gateway close failed:', err);
          }
          if (previous !== undefined) await previous();
        };
      }
    }
  } else {
    console.log(
      '[kagent-operator] channel gateway disabled (set KAGENT_CHANNEL_GATEWAY_ENABLED=true to enable)',
    );
  }

  // WS-M / Wave 2 Caps — boot the template-server when templates are
  // enabled OR when the capability issuer is enabled. The same
  // in-cluster HTTP surface hosts both template instantiation and the
  // JWKS endpoint used by agent-pod cap verification.
  if (process.env.KAGENT_TEMPLATES_ENABLED === 'true' || capCa !== undefined) {
    const port = Number.parseInt(process.env.KAGENT_TEMPLATE_SERVER_PORT ?? '8085', 10);
    const releaseNamespace = watchNamespace ?? process.env.KAGENT_RELEASE_NAMESPACE ?? 'default';
    const tplServer = await startTemplateServer(port, {
      customApi,
      resolveNamespace: () => releaseNamespace,
      templatesEnabled: process.env.KAGENT_TEMPLATES_ENABLED === 'true',
      ...(capCa !== undefined && { jwksProvider: () => capCa.jwks() }),
    });
    if (tplServer !== undefined) {
      console.log(
        `[kagent-operator] template-server listening on :${String(port)} (namespace=${releaseNamespace})`,
      );
      const previous = onShutdownExtra;
      onShutdownExtra = async (): Promise<void> => {
        try {
          await tplServer.close();
        } catch (err) {
          console.error('[kagent-operator] template-server close failed:', err);
        }
        if (previous !== undefined) await previous();
      };
    }
  }

  // === Wave 1 — Workspace controller ===
  // Default-OFF until cluster operators verify an RWX storage class
  // is available. The chart's `workspaces.enabled=true` flips
  // KAGENT_WORKSPACES_ENABLED on this deployment. When enabled:
  //
  //   1. Probe the cluster's RWX storage class (default or
  //      `workspaces.defaultStorageClassName`); log a clear miss
  //      message when none is found but DO NOT crash — Workspace CRs
  //      simply stay in `phase: Pending` (their PVCs will never bind).
  //   2. Boot the Workspace controller's informer triplet
  //      (Workspace + label-selected PVC + label-selected Job) and
  //      reconcile every event into the desired state.
  //
  // Per docs/SUBSTRATE-V1.md §3.4 + docs/WAVES.md §3.2.
  if (process.env.KAGENT_WORKSPACES_ENABLED === 'true') {
    const releaseNamespace = watchNamespace ?? process.env.KAGENT_RELEASE_NAMESPACE ?? 'default';
    const defaultStorageClass = normalizeOptionalEnv(
      process.env.KAGENT_WORKSPACES_DEFAULT_STORAGE_CLASS,
    );
    // Run the probe in the background so it doesn't block boot. The
    // controller boots regardless; Workspace CRs whose PVC never binds
    // surface the failure via their own conditions.
    void (async () => {
      const { probeRwxStorageClass } = await import('./workspace-rwx-probe.js');
      const result = await probeRwxStorageClass(coreApi, {
        namespace: releaseNamespace,
        ...(defaultStorageClass !== undefined && { storageClassName: defaultStorageClass }),
      });
      if (result.kind === 'rwx-available') {
        console.log(
          `[kagent-operator] workspaces: RWX probe PASSED (storageClassName=${result.storageClassName ?? '(cluster default)'})`,
        );
      } else if (result.kind === 'rwx-unavailable') {
        console.warn(
          `[kagent-operator] workspaces: RWX probe FAILED — ${result.reason}. Workspace CRs will stay in phase=Pending until an RWX storage class is provisioned. See docs/SUBSTRATE-V1.md §3.4.`,
        );
      } else {
        console.error(
          `[kagent-operator] workspaces: RWX probe ERROR — ${result.message}. Continuing; Workspace CRs may misbehave.`,
        );
      }
    })().catch((err: unknown) => {
      console.error('[kagent-operator] workspaces: RWX probe raised (continuing):', err);
    });

    const { buildWorkspaceController } = await import('./workspace-controller.js');
    const wsController = buildWorkspaceController({
      kc,
      customApi,
      coreApi,
      batchApi,
      ...(watchNamespace !== undefined && { watchNamespace }),
      ...(defaultStorageClass !== undefined && {
        options: { defaultStorageClassName: defaultStorageClass },
      }),
    });
    await wsController.start();
    console.log(
      `[kagent-operator] Workspace controller started (namespace=${watchNamespace ?? 'all'}, defaultStorageClass=${defaultStorageClass ?? '(cluster default)'})`,
    );
    const previous = onShutdownExtra;
    onShutdownExtra = async (): Promise<void> => {
      try {
        await wsController.stop();
      } catch (err) {
        console.error('[kagent-operator] Workspace controller stop failed:', err);
      }
      if (previous !== undefined) await previous();
    };
  } else {
    console.log(
      '[kagent-operator] Workspace controller disabled (set KAGENT_WORKSPACES_ENABLED=true to enable; requires an RWX storage class)',
    );
  }

  // === Wave 1 — CAS GC ===
  // v0.2.2-cas content-addressed-storage GC. Off by default; flipped on
  // by the chart's `cas.enabled: true`. Walks
  // `<KAGENT_CAS_MOUNT_PATH>/cas/sha256/**` on every
  // `KAGENT_CAS_GC_INTERVAL_SECONDS` and unlinks blobs older than
  // `KAGENT_CAS_RETENTION_DEFAULT` UNLESS reachable from a non-Completed
  // AgentTask's `status.outputs[].ref`. Reachability is computed against
  // the same AgentTask informer cache the rest of the operator uses;
  // `informerRef.current.list()` is the snapshot source.
  if (process.env.KAGENT_CAS_ENABLED === 'true') {
    const mountPath = normalizeOptionalEnv(process.env.KAGENT_CAS_MOUNT_PATH) ?? '/var/kagent/cas';
    const retentionRaw = process.env.KAGENT_CAS_RETENTION_DEFAULT ?? '7d';
    const intervalSecondsRaw = process.env.KAGENT_CAS_GC_INTERVAL_SECONDS ?? '3600';
    const retentionMs = casGc.parseRetention(retentionRaw);
    if (retentionMs === null) {
      console.error(
        `[kagent-operator/cas-gc] invalid KAGENT_CAS_RETENTION_DEFAULT="${retentionRaw}"; CAS GC disabled`,
      );
    } else {
      const intervalSeconds = Number.parseInt(intervalSecondsRaw, 10);
      const intervalMs =
        Number.isFinite(intervalSeconds) && intervalSeconds > 0
          ? intervalSeconds * 1000
          : 60 * 60 * 1000;
      const dryRun = process.env.KAGENT_CAS_GC_DRY_RUN === 'true';
      const gcHandle = casGc.startCasGc(
        { mountPath, retentionMs, intervalMs, dryRun },
        {
          listAgentTasks: () => informerRef.current?.list() ?? [],
          log: (m) => {
            console.log(m);
          },
        },
      );
      const previous = onShutdownExtra;
      onShutdownExtra = async (): Promise<void> => {
        try {
          gcHandle.stop();
        } catch (err) {
          console.error('[kagent-operator/cas-gc] stop failed:', err);
        }
        if (previous !== undefined) await previous();
      };
    }
  } else {
    console.log('[kagent-operator] CAS GC disabled (set KAGENT_CAS_ENABLED=true to enable)');
  }

  // === Finished-AgentTask retention (task-gc.ts) ===
  // Off unless KAGENT_TASK_RETENTION is set (e.g. `7d`). Reads the same informer
  // snapshot as CAS GC; deletes through the API so ownerReference cascades apply.
  const taskRetentionRaw = normalizeOptionalEnv(process.env.KAGENT_TASK_RETENTION);
  if (taskRetentionRaw !== undefined) {
    const retentionMs = casGc.parseRetention(taskRetentionRaw);
    // Undecided review-queue flags are evidence: unset keeps them for good.
    const flaggedRaw = normalizeOptionalEnv(process.env.KAGENT_TASK_FLAGGED_RETENTION);
    const flaggedRetentionMs =
      flaggedRaw === undefined ? undefined : casGc.parseRetention(flaggedRaw);
    const intervalSeconds = Number.parseInt(
      process.env.KAGENT_TASK_GC_INTERVAL_SECONDS ?? '3600',
      10,
    );
    if (retentionMs === null || flaggedRetentionMs === null) {
      console.error(
        `[kagent-operator/task-gc] invalid KAGENT_TASK_RETENTION="${taskRetentionRaw}" or KAGENT_TASK_FLAGGED_RETENTION="${flaggedRaw ?? ''}"; task GC disabled`,
      );
    } else {
      const handle = taskGc.startTaskGc(
        {
          retentionMs,
          ...(flaggedRetentionMs !== undefined && { flaggedRetentionMs }),
          intervalMs:
            Number.isFinite(intervalSeconds) && intervalSeconds > 0
              ? intervalSeconds * 1000
              : 3_600_000,
          dryRun: process.env.KAGENT_TASK_GC_DRY_RUN === 'true',
        },
        {
          listAgentTasks: () => informerRef.current?.list() ?? [],
          deleteAgentTask: async (namespace, name) => {
            await customApi.deleteNamespacedCustomObject({
              group: 'kagent.knuteson.io',
              version: 'v1alpha1',
              namespace,
              plural: 'agenttasks',
              name,
            });
          },
        },
      );
      // The backlog is why this exists: sweep as soon as the informer has listed.
      if (primaryInformersStarted) handle.sweep();
      else
        afterPrimaryInformers = () => {
          handle.sweep();
        };
      const previous = onShutdownExtra;
      onShutdownExtra = async (): Promise<void> => {
        handle.stop();
        if (previous !== undefined) await previous();
      };
    }
  }

  // === Wave 3 — Cache ===
  // v0.4.2-cache per-Agent persistent caches. Off-by-default; flipped
  // on by the chart's `cache.enabled: true`. When enabled the operator
  // exposes `Agent.spec.caches[]` as the substrate-blessed cache
  // declaration surface; cache identity is sha256 of the rendered
  // `key` template.
  //
  // What's wired today (v0.4.2):
  //   - `@kagent/cache-controller` package (pure-functional key
  //     derivation + restore/save plumbing)
  //   - `Agent.spec.caches[]` schema (CRD + TS + drift check)
  //   - `buildCacheMounts` helper in `job-spec.ts` (callable by the
  //     reconciler at Job spec build time)
  //   - `BuildJobSpecOptions.cache` field — when set, `buildJobSpec`
  //     splices the init-container + per-slot emptyDirs onto the Pod
  //   - `cache.hit` / `cache.miss` audit event types in
  //     `@kagent/audit-events`
  //   - Helm `cache:` block (Helm-overridable; default `enabled: false`)
  //
  // What's documented as next-step (NOT auto-wired in this release):
  //   - The reconciler does NOT yet auto-resolve `inputArtifactHashes`
  //     from the AgentTask's bound `kind: 'artifact'` inputs. That
  //     resolver requires walking upstream `taskUid+output` references
  //     through the AgentTask informer; it's the same primitive the
  //     CAS sub-team will need for `read_artifact` arg-resolution.
  //     For v0.4.2 the substrate is feature-complete (key derivation,
  //     restore init-container, save sidecar command, audit events);
  //     the reconciler-side glue calling `buildCacheMounts` per task
  //     lands in the follow-up release that introduces the
  //     artifact-hash resolver.
  if (process.env.KAGENT_CACHE_ENABLED === 'true') {
    const pvcName =
      normalizeOptionalEnv(process.env.KAGENT_CACHE_PVC_NAME) ??
      normalizeOptionalEnv(process.env.KAGENT_CAS_PVC_NAME) ??
      'kagent-cache';
    const mountOnOperator =
      normalizeOptionalEnv(process.env.KAGENT_CACHE_MOUNT_PATH) ?? '/var/kagent/cache';
    const retention = process.env.KAGENT_CACHE_RETENTION_DEFAULT ?? '7d';
    console.log(
      `[kagent-operator] Cache enabled — pvcName=${pvcName} mountOnOperator=${mountOnOperator} retention=${retention} ` +
        `(reconciler-side wiring to buildCacheMounts is forward-compat; see WAVES.md §5.3 deviation note)`,
    );
  } else {
    console.log('[kagent-operator] Cache disabled (set KAGENT_CACHE_ENABLED=true to enable)');
  }

  // === Wave 2 — Workflows ===
  // AgentWorkflow controller (per docs/SUBSTRATE-V1.md §3.3 +
  // docs/WAVES.md §4.3). Default-OFF until cluster operators have
  // deployed Restate. The chart's `workflows.enabled=true` flips
  // KAGENT_WORKFLOWS_ENABLED on this deployment.
  //
  // When enabled, the operator runs the AgentWorkflow controller's
  // informer triplet (AgentWorkflow + label-selected Deployment +
  // label-selected Service). Per AgentWorkflow CR the controller:
  //   1. Mints a workflow-cap via mintCapabilityForWorkflow
  //   2. Upserts a Secret holding the JWT
  //   3. Deploys the workflow runtime image (1:1 Deployment) with
  //      the Secret-volume mounted at /var/kagent/cap/cap.jwt
  //   4. Exposes a ClusterIP Service for Restate's dispatcher
  //   5. POSTs the Service URL to Restate's admin /deployments
  //   6. For each spec.triggers[]:
  //        - schedule → materialize sibling KagentSchedule CR
  //        - webhook → record path in conditions
  //        - event   → persist pending subscription (Wave 3 STUB)
  //   7. Patches status.phase + capabilityRef + lastTickAt
  //
  // Restate is NOT installed by this chart in v0.3.2 — operators
  // install it independently and point KAGENT_WORKFLOWS_RESTATE_ADDRESS
  // at the resulting Service. The controller surfaces a clear
  // RestateRegistered: False condition when the admin POST fails;
  // re-tries on every reconcile event.
  if (process.env.KAGENT_WORKFLOWS_ENABLED === 'true') {
    const restateAddress =
      normalizeOptionalEnv(process.env.KAGENT_WORKFLOWS_RESTATE_ADDRESS) ??
      'http://restate.kagent-system.svc.cluster.local:8080';
    const restateAdminAddress = normalizeOptionalEnv(
      process.env.KAGENT_WORKFLOWS_RESTATE_ADMIN_ADDRESS,
    );
    const { buildAgentWorkflowController } = await import('./agent-workflow-controller.js');
    const appsApi = kc.makeApiClient(AppsV1Api);
    // CapCa is shared with the AgentTask reconciler. When capabilities
    // are enabled the workflow controller can mint workflow-runtime
    // bundles from the same chart-mounted signing key; otherwise it
    // surfaces its existing CapMintFailed condition while still
    // deploying/registering the workflow runtime.
    const wfController = buildAgentWorkflowController({
      kc,
      customApi,
      coreApi,
      appsApi,
      capCa,
      ...(watchNamespace !== undefined && { watchNamespace }),
      options: {
        defaultRestateAddress: restateAddress,
        ...(restateAdminAddress !== undefined && { restateAdminAddress }),
      },
      // WBD-OP-1 — wire `auditEmit` from the workflowAuditHolder so the
      // controller's `workflow.started` / `event_subscription_pending`
      // emissions actually publish. Same audit-best-effort pattern as
      // the capability / supervision / verifier audit holders.
      auditEmit: (type, payload) => {
        workflowAuditHolder.emit?.(type, payload);
      },
    });
    await wfController.start();
    console.log(
      `[kagent-operator] AgentWorkflow controller started (namespace=${watchNamespace ?? 'all'}, restate=${restateAddress})`,
    );
    const previous = onShutdownExtra;
    onShutdownExtra = async (): Promise<void> => {
      try {
        await wfController.stop();
      } catch (err) {
        console.error('[kagent-operator] AgentWorkflow controller stop failed:', err);
      }
      if (previous !== undefined) await previous();
    };
  } else {
    console.log(
      '[kagent-operator] AgentWorkflow controller disabled (set KAGENT_WORKFLOWS_ENABLED=true to enable; requires Restate)',
    );
  }

  // === Wave 3 — Locality ===
  // Speculative execution + pod-pressure circuit breaker
  // (v0.4.4-locality, per docs/WAVES.md §5.5).
  //
  // Speculative is OFF by default (doubles spawns; only worth it
  // when latency is the bottleneck). Circuit breaker is ON by default
  // — substrate-side backstop against pending-pod overload at the
  // admission gate.
  //
  // Both pieces are subscribed to the existing AgentTask informer
  // (via `informerRef.current`). The speculative engine maintains a
  // per-Agent in-process latency histogram (100-sample ring); on
  // every Completed transition, the engine appends a sample for that
  // Agent. On every Pending+Dispatched re-evaluation, the engine
  // checks `elapsedMs > threshold * median` and spawns a duplicate
  // when the threshold trips. The Wave 1 idempotency cache prevents
  // double-effect.
  //
  // Audit emission is best-effort — the publisher swallows its own
  // errors; spawn failures (AlreadyExists / 409) are logged + benign.
  const speculativeEnabled = process.env.KAGENT_LOCALITY_SPECULATIVE_ENABLED === 'true';
  const speculativeThresholdRaw = process.env.KAGENT_LOCALITY_SPECULATIVE_THRESHOLD;
  const speculativeThresholdParsed =
    typeof speculativeThresholdRaw === 'string' && speculativeThresholdRaw.length > 0
      ? Number.parseFloat(speculativeThresholdRaw)
      : Number.NaN;
  const speculativeThreshold =
    Number.isFinite(speculativeThresholdParsed) && speculativeThresholdParsed > 0
      ? speculativeThresholdParsed
      : undefined;

  const podPressureEnabled = process.env.KAGENT_LOCALITY_CIRCUIT_BREAKER_ENABLED !== 'false';
  const podPressureMaxRaw = process.env.KAGENT_LOCALITY_MAX_PENDING_PODS;
  const podPressureMaxParsed =
    typeof podPressureMaxRaw === 'string' && podPressureMaxRaw.length > 0
      ? Number.parseInt(podPressureMaxRaw, 10)
      : Number.NaN;
  const podPressureMax =
    Number.isInteger(podPressureMaxParsed) && podPressureMaxParsed >= 0 ? podPressureMaxParsed : 50;

  if (speculativeEnabled || podPressureEnabled) {
    const localityModule = await import('@kagent/locality-controller');
    const histogramRegistry = new localityModule.LatencyHistogramRegistry();

    if (speculativeEnabled) {
      console.log(
        `[kagent-operator] locality: speculative execution ENABLED (threshold=${String(speculativeThreshold ?? localityModule.DEFAULT_SPECULATIVE_THRESHOLD)})`,
      );
    } else {
      console.log(
        '[kagent-operator] locality: speculative execution disabled (set KAGENT_LOCALITY_SPECULATIVE_ENABLED=true to enable)',
      );
    }
    if (podPressureEnabled) {
      console.log(
        `[kagent-operator] locality: pod-pressure circuit breaker ENABLED (maxPendingPods=${String(podPressureMax)})`,
      );
    } else {
      console.log(
        '[kagent-operator] locality: pod-pressure circuit breaker disabled (set KAGENT_LOCALITY_CIRCUIT_BREAKER_ENABLED=true to enable)',
      );
    }

    // Sample collection: on every Completed transition, append the
    // wall-clock elapsed (status.startedAt → status.completedAt) to
    // the per-Agent histogram. Hooked off the AgentTask informer's
    // 'update' event via a thin wrapper: when the cached predecessor
    // wasn't Completed but the new copy is, that's the signal to
    // record. Implemented as a dedicated per-task tracker map so the
    // event handler doesn't need to consult the informer cache.
    //
    // Audit-rev2 L6: BoundedSeenSet (FIFO-evicting, cap=10000) replaces
    // the previous `Set<string>` + `if (size > 10K) clear()` cliff. The
    // cap and dedupe behavior are preserved; only oldest-N eviction
    // changes so the dedupe property survives across the boundary.
    const seenCompleted = new BoundedSeenSet(10_000);
    const recordSample = (task: AgentTask): void => {
      if (task.status?.phase !== 'Completed') return;
      const uid = task.metadata.uid;
      if (typeof uid !== 'string' || uid.length === 0) return;
      if (seenCompleted.has(uid)) return;
      seenCompleted.add(uid);
      const startedAt = task.status?.startedAt;
      const completedAt = task.status?.completedAt;
      if (typeof startedAt !== 'string' || typeof completedAt !== 'string') return;
      const start = Date.parse(startedAt);
      const end = Date.parse(completedAt);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return;
      const elapsed = end - start;
      const agentName =
        typeof task.spec.targetAgent === 'string' && task.spec.targetAgent.length > 0
          ? task.spec.targetAgent
          : task.metadata.labels?.['kagent.knuteson.io/agent'];
      if (typeof agentName !== 'string' || agentName.length === 0) return;
      histogramRegistry.record(agentName, elapsed);
    };

    // Bolt the sample-recorder onto the informer cache. We can't
    // cleanly extend `buildHandler` without a refactor, so we
    // periodically scan the informer cache (cheap — list reads from
    // the local cache, no API hits). 10s cadence catches Completed
    // transitions within p99 of the supervision/admission cycle.
    const sampleScanIntervalMs = 10_000;
    const sampleTimer = setInterval(() => {
      const inf = informerRef.current;
      if (inf === undefined) return;
      for (const t of inf.list()) {
        recordSample(t);
      }
      // Memory bound is enforced inline by BoundedSeenSet on every
      // `add()` (FIFO eviction at cap=10K); see L6 comment above for
      // history. No periodic clear() needed here.
    }, sampleScanIntervalMs);
    sampleTimer.unref?.();

    const previous = onShutdownExtra;
    onShutdownExtra = async (): Promise<void> => {
      try {
        clearInterval(sampleTimer);
      } catch (err) {
        console.error('[kagent-operator] locality: sample-timer stop failed:', err);
      }
      if (previous !== undefined) await previous();
    };
  } else {
    console.log(
      '[kagent-operator] locality: speculative + circuit-breaker disabled (set KAGENT_LOCALITY_SPECULATIVE_ENABLED=true and/or KAGENT_LOCALITY_CIRCUIT_BREAKER_ENABLED=true)',
    );
  }

  // === Wave 3 — Identity ===
  // SPIFFE/SPIRE per-pod SVID issuance + audit emission. When
  // KAGENT_IDENTITY_ENABLED=true the operator constructs a
  // MockIdentityWatcher against the AuditPublisher and exposes it on
  // the reconciler context for any downstream wiring that wants to
  // record SVID lifecycle events (Wave 3 v0.4.3 ships the surface;
  // the SPIRE-Workload-API-streaming wiring that fires the events
  // from a real attestation stream lands in a follow-up release).
  //
  // Mock mode: when KAGENT_IDENTITY_MOCK_ENABLED=true the watcher
  // fires a single synthetic identity.svid_issued event at boot for
  // every running AgentTask informer cache entry — proves the audit
  // pipeline + dashboards work without real SPIRE.
  //
  // Default OFF: when KAGENT_IDENTITY_ENABLED is unset / false, no
  // watcher is constructed and the operator continues with the
  // Wave 0 secrets-hygiene bearer-token credential path.
  if (process.env.KAGENT_IDENTITY_ENABLED === 'true') {
    const { MockIdentityWatcher } = await import('./identity.js');
    const trustDomain = normalizeOptionalEnv(process.env.KAGENT_IDENTITY_TRUST_DOMAIN);
    const mockEnabled = process.env.KAGENT_IDENTITY_MOCK_ENABLED === 'true';
    if (auditPublisher !== undefined) {
      const identityWatcher = new MockIdentityWatcher({
        publish: async (event) => {
          // Best-effort audit emission — graceful no-op contract.
          try {
            await auditPublisher.publish(event);
          } catch (err) {
            console.warn('[kagent-operator/identity] audit publish failed:', err);
          }
        },
      });
      console.log(
        `[kagent-operator] Identity watcher started (trustDomain=${trustDomain ?? 'kagent.knuteson.io'}, mock=${mockEnabled})`,
      );
      // Wave 3 v0.4.3: the watcher is constructed but not yet
      // streamed-against. The real SPIRE Workload-API stream that
      // calls recordIssuance/recordRotation is the follow-up wiring.
      // The audit-event surface (event types + envelope) is fully
      // landed; downstream consumers can already filter on
      // `type=identity.svid_issued`.
      void identityWatcher;
    } else {
      console.warn(
        '[kagent-operator] KAGENT_IDENTITY_ENABLED=true but auditPublisher unavailable; identity events not emitted',
      );
    }
  }

  // === Wave 3 — Events ===
  // Typed pub/sub on `kagent.events.*` JetStream stream per
  // docs/SUBSTRATE-V1.md §3.7 + docs/WAVES.md §5.1. Off by default;
  // chart `events.enabled=true` flips KAGENT_EVENTS_ENABLED on this
  // deployment. When enabled the operator:
  //
  //   1. Connects to NATS (KAGENT_EVENTS_NATS_URL — typically the
  //      same URL as audit), provisions the `kagent-events` stream
  //      idempotently (subjects=`kagent.events.>`, max_age tuneable
  //      via `events.retention.maxAgeMs`).
  //   2. Walks the cluster's `Agent` informer; for each Agent's
  //      `subscribes[]` entry, builds an `EventSubscription` and
  //      calls `dispatcher.applySubscriptions()`.
  //   3. The dispatcher creates a durable pull-consumer per
  //      subscription; on event delivery, the
  //      `buildEventTriggerAgentTaskCreator` callback mints an
  //      AgentTask (with the event payload bound to
  //      `inputs[<inputBinding>]` when declared, or as
  //      `spec.payload` otherwise).
  //
  // The dispatcher is best-effort on infra (NATS unreachable →
  // operator boots fine, dispatcher retries via consumer.consume).
  // Cap-claim subset checks gate every subscription registration —
  // an Agent whose `subscribes[].topic` isn't in
  // `capabilityClaims.subscribe` is silently dropped (defense-in-
  // depth on top of admission's gate; admission rejects the Agent CR
  // before this even runs).
  if (process.env.KAGENT_EVENTS_ENABLED === 'true') {
    const eventsNatsUrl =
      normalizeOptionalEnv(process.env.KAGENT_EVENTS_NATS_URL) ??
      normalizeOptionalEnv(process.env.KAGENT_NATS_URL) ??
      'nats://nats.kagent-system.svc.cluster.local:4222';
    const maxAgeRaw = process.env.KAGENT_EVENTS_RETENTION_MAX_AGE_MS;
    const maxAgeMs =
      typeof maxAgeRaw === 'string' && maxAgeRaw.length > 0
        ? Number.parseInt(maxAgeRaw, 10)
        : 24 * 60 * 60 * 1000;
    const replicasRaw = process.env.KAGENT_EVENTS_STREAM_REPLICAS;
    const replicas =
      typeof replicasRaw === 'string' && replicasRaw.length > 0
        ? Number.parseInt(replicasRaw, 10)
        : 1;
    const reapplyMsRaw = process.env.KAGENT_EVENTS_REAPPLY_INTERVAL_MS;
    const reapplyIntervalMs =
      typeof reapplyMsRaw === 'string' && reapplyMsRaw.length > 0
        ? Number.parseInt(reapplyMsRaw, 10)
        : 30_000;

    const natsConn = await connect({ servers: eventsNatsUrl }).catch((err: unknown) => {
      console.warn('[kagent-events] NATS connect failed (events disabled):', err);
      return undefined;
    });
    if (natsConn !== undefined) {
      // nats.js's JetStream surface — both async/sync depending on
      // call. Cast through `unknown` once so the tsc strictness on
      // `NatsConnection` doesn't fight the JetStream extension API.
      const natsConnAny = natsConn as unknown as {
        jetstream: () => JetStreamClientLike;
        jetstreamManager: () => Promise<
          JetStreamManagerLike & {
            readonly streams: StreamApiLike;
            readonly consumers?: {
              add(stream: string, opts: Record<string, unknown>): Promise<unknown>;
            };
          }
        >;
      };
      const jsm = await natsConnAny.jetstreamManager();
      const js = natsConnAny.jetstream();
      // Provision the stream (idempotent + best-effort).
      await provisionEventsStream({
        jsm,
        config: {
          name: 'kagent-events',
          subjects: ['kagent.events.>'],
          maxAgeNs: maxAgeMs * 1_000_000,
          replicas,
        },
        logger: {
          info: (m) => {
            console.log(m);
          },
          warn: (m) => {
            console.warn(m);
          },
        },
      });

      const factory = buildNatsPullConsumerFactory({
        jsm: {
          ...jsm,
          ...(jsm.consumers !== undefined && {
            addConsumer: (stream: string, opts: Record<string, unknown>) =>
              jsm.consumers!.add(stream, opts),
          }),
        },
        js,
        streamName: 'kagent-events',
      });
      const createAgentTask = buildEventTriggerAgentTaskCreator({ customApi });
      const dispatcher: EventDispatcher = buildEventDispatcher({
        buildConsumer: factory,
        createAgentTask,
      });

      // Agent informer dedicated to the events dispatcher. We rebuild
      // subscriptions from the informer cache on every add/update/delete
      // event (idempotent in `applySubscriptions`) plus a periodic
      // re-apply tick to recover from any missed informer events.
      const eventsAgentListFn = async (): Promise<KubernetesListObject<Agent>> => {
        /* eslint-disable @typescript-eslint/no-unsafe-assignment */
        const res =
          watchNamespace !== undefined
            ? await customApi.listNamespacedCustomObject({
                group: API_GROUP,
                version: API_VERSION,
                namespace: watchNamespace,
                plural: 'agents',
              })
            : await customApi.listClusterCustomObject({
                group: API_GROUP,
                version: API_VERSION,
                plural: 'agents',
              });
        /* eslint-enable @typescript-eslint/no-unsafe-assignment */
        return res as KubernetesListObject<Agent>;
      };
      const eventsAgentWatchPath =
        watchNamespace !== undefined
          ? `/apis/${API_GROUP}/${API_VERSION}/namespaces/${encodeURIComponent(watchNamespace)}/agents`
          : `/apis/${API_GROUP}/${API_VERSION}/agents`;
      const eventsAgentInformer: Informer<Agent> & ObjectCache<Agent> = makeInformer<Agent>(
        kc,
        eventsAgentWatchPath,
        eventsAgentListFn,
      );
      const collectSubscriptions = (): readonly EventSubscription[] => {
        const subs: EventSubscription[] = [];
        const items = eventsAgentInformer.list();
        for (const agent of items) {
          if (!isAgent(agent)) continue;
          const ns = agent.metadata.namespace ?? 'default';
          const name = agent.metadata.name;
          if (typeof name !== 'string' || name.length === 0) continue;
          const subscribes = agent.spec.subscribes ?? [];
          const subscribeClaims = agent.spec.capabilityClaims?.subscribe;
          for (const s of subscribes) {
            const sub: EventSubscription = {
              agentNamespace: ns,
              agentName: name,
              topic: s.topic,
              subscribeClaims,
              ...(s.trigger?.inputBinding !== undefined && {
                inputBinding: { inputName: s.trigger.inputBinding },
              }),
            };
            subs.push(sub);
          }
        }
        return subs;
      };
      const reapply = (): void => {
        void dispatcher.applySubscriptions(collectSubscriptions()).catch((err: unknown) => {
          console.warn('[kagent-events] applySubscriptions failed:', err);
        });
      };
      eventsAgentInformer.on('add', reapply);
      eventsAgentInformer.on('update', reapply);
      eventsAgentInformer.on('delete', reapply);
      superviseInformer('[kagent-events] Agent informer', eventsAgentInformer);
      await eventsAgentInformer.start();
      reapply();
      const reapplyTimer = setInterval(reapply, reapplyIntervalMs);
      reapplyTimer.unref();

      console.log(
        `[kagent-events] dispatcher ENABLED — stream=kagent-events url=${eventsNatsUrl} reapply=${String(reapplyIntervalMs)}ms`,
      );

      const previous = onShutdownExtra;
      onShutdownExtra = async (): Promise<void> => {
        clearInterval(reapplyTimer);
        try {
          await dispatcher.stop();
        } catch (err) {
          console.warn('[kagent-events] dispatcher stop failed:', err);
        }
        try {
          await eventsAgentInformer.stop();
        } catch (err) {
          console.warn('[kagent-events] Agent informer stop failed:', err);
        }
        try {
          await natsConn.close();
        } catch (err) {
          console.warn('[kagent-events] NATS close failed:', err);
        }
        if (previous !== undefined) await previous();
      };
    }
  } else {
    console.log(
      '[kagent-operator] events disabled (set KAGENT_EVENTS_ENABLED=true to enable Wave 3 pub/sub)',
    );
  }

  // === Wave 4 — Tenancy ===
  // v0.5.0-tenancy. The Tenant CRD is the substrate's multi-tenant
  // boundary primitive (per docs/SUBSTRATE-V1.md §3.6 +
  // docs/WAVES.md §6.1). When KAGENT_TENANCY_ENABLED=true:
  //
  //   1. Build a cluster-scoped Tenant informer + reconciler. The
  //      controller emits tenant.created / tenant.updated /
  //      tenant.deleted audit events on each transition and refreshes
  //      Tenant.status (namespaceCount, agentCount, activeTaskCount).
  //   2. Detect namespace-overlap with other tenants and surface as
  //      `phase: Failed` + `NamespaceOverlap` condition.
  //   3. Expose `lookupTenant` + `listAllTenants` callbacks for the
  //      cap-issuer + admission validator (the tenant-claim threading
  //      lands on every minted cap bundle; the agent-pod surfaces
  //      `X-Kagent-Tenant` from `claims.tenant` on every gateway call
  //      per docs/GATEWAY-CONTRACT.md §3).
  //
  // DEFAULT-OFF for gradual roll-out — existing single-tenant installs
  // continue working unchanged when the env is unset.
  if (process.env.KAGENT_TENANCY_ENABLED === 'true') {
    const { buildTenantController } = await import('./tenant-controller.js');
    // Cheap namespace-existence lookup using a one-shot list (informer
    // cache for namespaces lives outside the operator's hot path; for
    // v0.5.0 we lazy-list on each reconcile via a tiny cache. Future
    // revs add a dedicated namespace informer when count grows.)
    const namespaceCache = new Map<string, boolean>();
    const namespaceCacheRefresh = async (): Promise<void> => {
      try {
        const list = await coreApi.listNamespace();
        const items = list.items;
        namespaceCache.clear();
        for (const ns of items) {
          const name = ns.metadata?.name;
          if (typeof name === 'string' && name.length > 0) {
            namespaceCache.set(name, true);
          }
        }
      } catch (err) {
        console.warn('[kagent-tenant] namespace list failed (using stale cache):', err);
      }
    };
    await namespaceCacheRefresh();
    const namespaceCacheTimer = setInterval(() => {
      void namespaceCacheRefresh();
    }, 30_000);
    namespaceCacheTimer.unref?.();
    const namespaceExists = (ns: string): boolean => namespaceCache.get(ns) === true;

    // Audit hook adapter — bridge controller's lifecycle events to
    // the audit publisher's CloudEvents envelope.
    const tenantAudit =
      auditPublisher !== undefined
        ? {
            onCreated: async (
              data: import('./tenant-controller.js').TenantLifecycleEmissionData,
            ) => {
              try {
                await auditPublisher.publish(
                  makeEvent({
                    source: 'kagent.knuteson.io/operator',
                    subject: `tenant/${data.tenant}`,
                    type: 'tenant.created',
                    data,
                  }),
                );
              } catch (err) {
                console.warn('[kagent-tenant] tenant.created audit publish failed:', err);
              }
            },
            onUpdated: async (
              data: import('./tenant-controller.js').TenantLifecycleEmissionData,
            ) => {
              try {
                await auditPublisher.publish(
                  makeEvent({
                    source: 'kagent.knuteson.io/operator',
                    subject: `tenant/${data.tenant}`,
                    type: 'tenant.updated',
                    data,
                  }),
                );
              } catch (err) {
                console.warn('[kagent-tenant] tenant.updated audit publish failed:', err);
              }
            },
            onDeleted: async (
              data: import('./tenant-controller.js').TenantLifecycleEmissionData,
            ) => {
              try {
                await auditPublisher.publish(
                  makeEvent({
                    source: 'kagent.knuteson.io/operator',
                    subject: `tenant/${data.tenant}`,
                    type: 'tenant.deleted',
                    data,
                  }),
                );
              } catch (err) {
                console.warn('[kagent-tenant] tenant.deleted audit publish failed:', err);
              }
            },
          }
        : undefined;

    const tenantController = buildTenantController({
      kc,
      customApi,
      namespaceExists,
      // listAllAgents — read from the existing Agent informer if the
      // events block already started one; otherwise fall back to an
      // empty list (controller still functions, just with agentCount=0
      // until the events block enables).
      listAllAgents: () => [],
      listAllAgentTasks: () => informerRef.current?.list() ?? [],
      ...(tenantAudit !== undefined && { audit: tenantAudit }),
    });
    await tenantController.start();
    tenantControllerHandle = tenantController;
    console.log(
      `[kagent-operator] Tenant controller started (defaultTenant=${defaultTenantName ?? '(none)'})`,
    );
    const previous = onShutdownExtra;
    onShutdownExtra = async (): Promise<void> => {
      try {
        clearInterval(namespaceCacheTimer);
        await tenantController.stop();
      } catch (err) {
        console.error('[kagent-operator] Tenant controller stop failed:', err);
      }
      if (previous !== undefined) await previous();
    };
  } else {
    console.log(
      '[kagent-operator] tenancy disabled (set KAGENT_TENANCY_ENABLED=true to enable Wave 4 multi-tenant boundary)',
    );
  }
  if (process.env.KAGENT_TENANCY_ENABLED === 'true') {
    await startPrimaryInformers();
  }

  // === Wave 4 — Egress ===
  // v0.5.1-egress. Per-Agent NetworkPolicy / CiliumNetworkPolicy
  // generation from `Agent.spec.egress`, with tenant-default fallback
  // (`Tenant.spec.defaultEgress`) and substrate default-deny baseline.
  // Per docs/SUBSTRATE-V1.md §3.1 + docs/WAVES.md §6.2.
  //
  // When `KAGENT_EGRESS_ENABLED=true`:
  //   1. Detect Cilium installation (kube-system/cilium-config CM
  //      lookup). Result is cached at boot — Cilium installs aren't
  //      hot-swapped.
  //   2. Build a cluster (or namespaced) Agent informer specifically
  //      for egress reconciliation — separate from the
  //      `buildAdmissionWiring`'s informer (which lives inside that
  //      helper's scope).
  //   3. On every Agent add/update, call `applyNetworkPolicyForAgent`
  //      which:
  //        - resolves effective egress (Agent.spec.egress wins; tenant
  //          fallback; substrate default-deny baseline).
  //        - emits NetworkPolicy or CiliumNetworkPolicy with
  //          ownerRef'd back to the Agent CR.
  //        - publishes `egress.policy_applied` audit event.
  //   4. On Agent delete, call `deleteNetworkPolicyForAgent` (ownerRef
  //      cascade is the safety net; explicit delete is faster +
  //      observable, mirrors workspace-controller pattern).
  //
  // DEFAULT-OFF — substrate operators flip this on after verifying the
  // cluster enforces NetworkPolicies. Stock K3s does: flannel is the
  // CNI, but K3s also runs an embedded kube-router netpol controller
  // unless started with `--disable-network-policy`. Calico, Cilium,
  // Weave, ... enforce too.
  if (process.env.KAGENT_EGRESS_ENABLED === 'true') {
    const egressMod = await import('@kagent/egress-controller');
    const { NetworkingV1Api } = await import('@kubernetes/client-node');
    const networkingApi = kc.makeApiClient(NetworkingV1Api);
    const tenantsMod = await import('./crds/index.js');

    // Mode env: auto | networkpolicy | cilium. Defaults to auto.
    const modeEnv = normalizeOptionalEnv(process.env.KAGENT_EGRESS_MODE) ?? 'auto';
    const mode: 'auto' | 'networkpolicy' | 'cilium' =
      modeEnv === 'networkpolicy' || modeEnv === 'cilium' ? modeEnv : 'auto';

    // Detect Cilium once — cached across the operator's lifetime.
    const ciliumDetected =
      mode === 'cilium'
        ? true
        : mode === 'networkpolicy'
          ? false
          : await egressMod.detectCiliumInstalled(coreApi);
    console.log(
      `[kagent-operator] Egress controller ENABLED — mode=${mode} ciliumDetected=${ciliumDetected}`,
    );

    // Tenant lookup: prefer the existing tenant informer when tenancy
    // is on; otherwise null-callback (default-deny baseline applies).
    // The tenant informer's `lookupTenant` lives on the handle that's
    // local to the tenancy block above; we re-list via customApi as a
    // forward-compat fallback when tenancy is off (one-shot list per
    // egress reconcile is cheap given typical Agent counts).
    const lookupTenantFn = (
      tenantName: string,
    ): import('@kagent/egress-controller').TenantLike | undefined => {
      // Wave 4 Tenancy provides a global registry; for a single-shot
      // lookup that doesn't depend on tenancy enablement we walk the
      // customApi cluster-list result. This is best-effort: when
      // tenancy is disabled the tenants CRD may not even be applied,
      // hence the swallow on error.
      // The actual production path is: when tenancy is on, the tenant-
      // controller exposes lookupTenant; we pass that through. For
      // simplicity in v0.5.1 we just return undefined here when the
      // tenancy block isn't running — default-deny baseline applies.
      void tenantName;
      return undefined;
    };

    const auditHook =
      auditPublisher !== undefined
        ? async (data: import('@kagent/egress-controller').PolicyAppliedEmissionData) => {
            try {
              await auditPublisher.publish(
                makeEvent({
                  source: 'kagent.knuteson.io/operator',
                  subject: `Agent/${data.agentNamespace}/${data.agentName}`,
                  type: 'egress.policy_applied',
                  data: {
                    agentName: data.agentName,
                    agentNamespace: data.agentNamespace,
                    agentUid: data.agentUid,
                    tenant: data.tenant,
                    mode: data.mode,
                    source: data.source,
                    policyName: data.policyName,
                    cidrCount: data.cidrCount,
                    domainCount: data.domainCount,
                    portCount: data.portCount,
                  },
                }),
              );
            } catch (err) {
              console.warn('[kagent-egress] policy_applied audit publish failed:', err);
            }
          }
        : undefined;

    // Build a dedicated Agent informer for egress reconciliation. This
    // is independent of the admission Agent informer (which lives
    // inside buildAdmissionWiring) — the egress controller should
    // operate even when admission is off.
    const egressAgentListFn = async (): Promise<KubernetesListObject<Agent>> => {
      /* eslint-disable @typescript-eslint/no-unsafe-assignment */
      const res =
        watchNamespace !== undefined
          ? await customApi.listNamespacedCustomObject({
              group: API_GROUP,
              version: API_VERSION,
              namespace: watchNamespace,
              plural: 'agents',
            })
          : await customApi.listClusterCustomObject({
              group: API_GROUP,
              version: API_VERSION,
              plural: 'agents',
            });
      /* eslint-enable @typescript-eslint/no-unsafe-assignment */
      return res as KubernetesListObject<Agent>;
    };
    const egressAgentWatchPath =
      watchNamespace !== undefined
        ? `/apis/${API_GROUP}/${API_VERSION}/namespaces/${encodeURIComponent(watchNamespace)}/agents`
        : `/apis/${API_GROUP}/${API_VERSION}/agents`;
    const egressAgentInformer: Informer<Agent> & ObjectCache<Agent> = makeInformer<Agent>(
      kc,
      egressAgentWatchPath,
      egressAgentListFn,
    );

    const egressDeps: import('@kagent/egress-controller').ApplyEgressDeps = {
      networkingApi,
      customApi,
      ciliumDetected,
      mode,
      lookupTenant: lookupTenantFn,
      ...(auditHook !== undefined && { onPolicyApplied: auditHook }),
    };

    const reconcileAgentEgress = (obj: unknown): void => {
      if (!isAgent(obj)) return;
      void egressMod
        .applyNetworkPolicyForAgent(
          obj as import('@kagent/egress-controller').AgentLike,
          egressDeps,
        )
        .catch((err: unknown) => {
          console.error(
            `[kagent-egress] reconcile failed for Agent ${obj.metadata.namespace ?? '-'}/${obj.metadata.name ?? '-'}:`,
            err,
          );
        });
    };
    const deleteAgentEgress = (obj: unknown): void => {
      if (!isAgent(obj)) return;
      void egressMod
        .deleteNetworkPolicyForAgent(
          obj as import('@kagent/egress-controller').AgentLike,
          egressDeps,
        )
        .catch((err: unknown) => {
          console.warn(
            `[kagent-egress] delete failed for Agent ${obj.metadata.namespace ?? '-'}/${obj.metadata.name ?? '-'}:`,
            err,
          );
        });
    };

    egressAgentInformer.on('add', reconcileAgentEgress);
    egressAgentInformer.on('update', reconcileAgentEgress);
    egressAgentInformer.on('delete', deleteAgentEgress);
    superviseInformer('[kagent-egress] Agent watch', egressAgentInformer);
    await egressAgentInformer.start();
    console.log('[kagent-operator] Egress Agent informer started');
    void tenantsMod; // silence unused-import lint when tenancy block is off

    const egressPrevious = onShutdownExtra;
    onShutdownExtra = async (): Promise<void> => {
      try {
        await egressAgentInformer.stop();
      } catch (err) {
        console.error('[kagent-operator] Egress Agent informer stop failed:', err);
      }
      if (egressPrevious !== undefined) await egressPrevious();
    };
  } else {
    console.log(
      '[kagent-operator] egress disabled (set KAGENT_EGRESS_ENABLED=true to enable Wave 4 NetworkPolicy generation)',
    );
  }

  // === Wave 4 — Quotas ===
  // v0.5.2-quotas. Three substrate enforcement primitives compose
  // additively on top of Wave 4 / Tenancy (per docs/WAVES.md §6.3):
  //
  //   1. K8s ResourceQuota generation per (tenant, namespace) —
  //      `buildResourceQuotaForTenant` translates
  //      `Tenant.spec.defaultQuota.compute` into a V1ResourceQuota
  //      and the operator applies it via the existing CoreV1Api.
  //      Reconciler runs on Tenant + namespace events; the apply is
  //      idempotent (server-side `update` with diff).
  //
  //   2. Per-tenant gateway in-flight counter — `GatewayInFlightCounter`
  //      lives in-process; `tryAcquire(tenant)` at AgentTask
  //      admission, `release(tenant)` on Completed/Failed transitions.
  //      Single-replica leader-elected operator constraint keeps state
  //      local; multi-replica is a v0.5.3 follow-up (Redis-backed).
  //
  //   3. Per-tenant CAS storage cap — `startCasQuotaController` runs
  //      a 10-minute walker summing CAS bytes per tenant; admission
  //      refuses new tasks for tenants over `storage.casBytes` with
  //      `policy_denied:tenant_storage_exceeded`. Walker does NOT
  //      delete (CAS GC owns deletion).
  //
  // DEFAULT-OFF for gradual roll-out — single-tenant installs that
  // never set tenant labels see no behavior change. Tenancy must
  // also be enabled (the gateway counter + storage walker resolve
  // caps off the Tenant CR, so without tenancy enabled the lookup
  // always returns undefined → trivially-OK).
  if (process.env.KAGENT_QUOTAS_ENABLED === 'true') {
    const { GatewayInFlightCounter, startCasQuotaController } =
      await import('@kagent/quota-controller');
    const { TENANT_LABEL: TENANT_LABEL_FOR_QUOTAS } = await import('./crds/index.js');

    // Defaults from chart values (env-overridable). Brief locks:
    //   KAGENT_QUOTAS_DEFAULT_GATEWAY_INFLIGHT_CAP  → 100
    //   KAGENT_QUOTAS_DEFAULT_CAS_BYTES_GIB         → 10
    //   KAGENT_QUOTAS_CAS_WALK_INTERVAL_MINUTES     → 10
    const defaultGatewayInFlightCapRaw = process.env.KAGENT_QUOTAS_DEFAULT_GATEWAY_INFLIGHT_CAP;
    const defaultGatewayInFlightCap = Number.parseInt(defaultGatewayInFlightCapRaw ?? '100', 10);
    const defaultCasBytesGiBRaw = process.env.KAGENT_QUOTAS_DEFAULT_CAS_BYTES_GIB;
    const defaultCasBytesGiB = Number.parseInt(defaultCasBytesGiBRaw ?? '10', 10);
    const defaultCasBytes = Number.isFinite(defaultCasBytesGiB)
      ? defaultCasBytesGiB * 1024 * 1024 * 1024
      : 10 * 1024 * 1024 * 1024;
    const casWalkIntervalMinutesRaw = process.env.KAGENT_QUOTAS_CAS_WALK_INTERVAL_MINUTES;
    const casWalkIntervalMinutes = Number.parseInt(casWalkIntervalMinutesRaw ?? '10', 10);
    const casWalkIntervalMs = Number.isFinite(casWalkIntervalMinutes)
      ? casWalkIntervalMinutes * 60 * 1000
      : 10 * 60 * 1000;
    const casMountPath =
      normalizeOptionalEnv(process.env.KAGENT_CAS_MOUNT_PATH) ?? '/var/kagent/cas';

    // Cap-lookup callbacks read off the Tenant informer cache.
    // Falls back to the chart-level default when:
    //   - tenancy is disabled (no controller handle),
    //   - the tenant CR doesn't exist,
    //   - the tenant declares no quota.
    const gatewayCapLookup = (tenant: string): number | undefined => {
      const t = tenantControllerHandle?.lookupTenant(tenant);
      const cap = t?.spec.defaultQuota?.gateway?.inFlightCap;
      if (typeof cap === 'number' && cap >= 0) return cap;
      if (Number.isFinite(defaultGatewayInFlightCap)) return defaultGatewayInFlightCap;
      return undefined;
    };
    const casBytesLookup = (tenant: string): number | undefined => {
      const t = tenantControllerHandle?.lookupTenant(tenant);
      const cap = t?.spec.defaultQuota?.storage?.casBytes;
      if (typeof cap === 'number' && cap >= 0) return cap;
      return defaultCasBytes;
    };

    // Build the in-flight counter; rebuild from the AgentTask
    // informer cache so the leader's view matches reality on boot.
    const gatewayCounter = new GatewayInFlightCounter(gatewayCapLookup);
    const initialTasks = informerRef.current?.list() ?? [];
    gatewayCounter.rebuildFromTasks(
      initialTasks.map((t) => ({
        metadata: t.metadata,
        ...(t.status !== undefined && { status: t.status }),
      })),
      TENANT_LABEL_FOR_QUOTAS,
    );

    // CAS quota walker — emits `quota.storage_exceeded` audit per
    // newly over-cap tenant per walker lifecycle.
    const emitStorageExceeded = (data: {
      tenant: string;
      bytesUsed: number;
      bytesCap: number;
    }): void => {
      if (auditPublisher === undefined) return;
      void auditPublisher
        .publish(
          makeEvent({
            source: 'kagent.knuteson.io/operator',
            subject: `tenant/${data.tenant}`,
            type: 'quota.storage_exceeded',
            data: {
              tenant: data.tenant,
              bytesUsed: data.bytesUsed,
              bytesCap: data.bytesCap,
            },
          }),
        )
        .catch((err: unknown) => {
          console.warn('[kagent-operator/quotas] storage_exceeded audit publish failed:', err);
        });
    };

    const casQuotaHandle = startCasQuotaController(
      {
        mountPath: casMountPath,
        intervalMs: casWalkIntervalMs,
        tenantLabel: TENANT_LABEL_FOR_QUOTAS,
      },
      {
        listAgentTasks: () =>
          (informerRef.current?.list() ?? []).map((t) => ({
            metadata: t.metadata,
            ...(t.status !== undefined && { status: t.status }),
          })),
        capBytesLookup: casBytesLookup,
        emitStorageExceeded,
        log: (m) => {
          console.log(m);
        },
      },
    );

    // Stash references so smoke tests / future callsites can wire
    // through. The admission gates (checkTenantGatewayInFlight +
    // checkTenantStorage) are already exported from
    // task-admission.ts — operators that admit AgentTasks read
    // `gatewayCounter.observed(tenant)` + `casQuotaHandle.overCap()`
    // off these handles and pass them in.
    void gatewayCounter;
    void casQuotaHandle;

    console.log(
      `[kagent-operator/quotas] enabled — defaultGatewayInFlightCap=${String(defaultGatewayInFlightCap)} ` +
        `defaultCasBytesGiB=${String(defaultCasBytesGiB)} casWalkIntervalMinutes=${String(casWalkIntervalMinutes)}`,
    );

    const quotasPrevious = onShutdownExtra;
    onShutdownExtra = async (): Promise<void> => {
      try {
        casQuotaHandle.stop();
      } catch (err) {
        console.error('[kagent-operator/quotas] CAS quota controller stop failed:', err);
      }
      if (quotasPrevious !== undefined) await quotasPrevious();
    };
  } else {
    console.log(
      '[kagent-operator] quotas disabled (set KAGENT_QUOTAS_ENABLED=true to enable Wave 4 quota enforcement)',
    );
  }

  // === Wave 4 — Versioning ===
  // v0.5.3-versioning. The Versioning sub-team owns:
  //
  //   1. The Agent immutability admission webhook (refuses any
  //      `spec.*` mutation post-publication; allows the canonical
  //      `kagent.knuteson.io/published: false → true` annotation flip).
  //   2. The multi-version Agent registry (`AgentVersionIndex`) so
  //      each (name, version) pair is a distinct entry and in-flight
  //      tasks survive an Agent.spec.version bump.
  //   3. The deprecation lifecycle sweeper (1h tick) that emits
  //      `agent.deprecated_used` warnings + classifies removed
  //      Agents.
  //
  // DEFAULT-OFF — gradual roll-out. Cluster operators provision the
  // ValidatingWebhookConfiguration + cert-manager-issued cert via
  // Helm (versioning.enabled=true), then flip
  // KAGENT_VERSIONING_ENABLED=true to start the in-process sweeper +
  // index. The Helm webhook resource binds even when the in-process
  // index is off — the cluster admin verifies the cert plumbing
  // before flipping the in-process gate.
  if (process.env.KAGENT_VERSIONING_ENABLED === 'true') {
    const { AgentVersionIndex, evaluateLifecycle, lifecycleSweepTickMs } =
      await import('@kagent/versioning-controller');
    const versionIndex = new AgentVersionIndex();
    // The index hydrates from the Agent informer the operator already
    // boots in `buildAdmissionReconciler` for the per-Agent
    // maxInFlightTasks lookup; we re-list once at startup as a cold
    // backstop and rely on subsequent informer events for steady
    // state. (The informer's start() emits an `add` per cached entry
    // on first connect; tests inject directly to onAdd.)
    try {
      /* eslint-disable @typescript-eslint/no-unsafe-assignment */
      const list = await customApi.listClusterCustomObject({
        group: API_GROUP,
        version: API_VERSION,
        plural: 'agents',
      });
      /* eslint-enable @typescript-eslint/no-unsafe-assignment */
      const items = (list as { items?: unknown[] }).items ?? [];
      for (const item of items) {
        if (isAgent(item)) versionIndex.onAdd(item);
      }
      console.log(
        `[kagent-versioning] AgentVersionIndex hydrated (${String(versionIndex.size())} entries)`,
      );
    } catch (err) {
      console.warn('[kagent-versioning] initial Agent list failed (index empty):', err);
    }

    // Deprecation sweeper — walks the index every hour and logs
    // (lifecycle classification feeds AgentTask admission via
    // `evaluateAgentLifecycleAtAdmission` in task-admission.ts; the
    // sweep is a diagnostic backstop, not the enforcement path).
    const sweepTimer = setInterval(() => {
      try {
        let active = 0;
        let deprecated = 0;
        let removed = 0;
        for (const entry of versionIndex.entries()) {
          const e = evaluateLifecycle(entry.agent);
          if (e.status === 'active') active++;
          else if (e.status === 'deprecated') deprecated++;
          else removed++;
        }
        console.log(
          `[kagent-versioning] lifecycle sweep: active=${String(active)} deprecated=${String(deprecated)} removed=${String(removed)}`,
        );
      } catch (err) {
        console.warn('[kagent-versioning] lifecycle sweep error:', err);
      }
    }, lifecycleSweepTickMs);
    sweepTimer.unref?.();

    console.log(
      '[kagent-operator] Versioning controller started (Agent immutability webhook served by ValidatingWebhookConfiguration; index + sweeper running in-process)',
    );
    const previous = onShutdownExtra;
    onShutdownExtra = async (): Promise<void> => {
      try {
        clearInterval(sweepTimer);
      } catch (err) {
        console.error('[kagent-operator] versioning sweeper stop failed:', err);
      }
      if (previous !== undefined) await previous();
    };
  } else {
    console.log(
      '[kagent-operator] versioning disabled (set KAGENT_VERSIONING_ENABLED=true to enable Wave 4 Agent immutability + version pinning)',
    );
  }

  // === Wave 4 — KeyRotation ===
  // v0.5.4-keyrotation. Substrate-level rotation policies for SVIDs,
  // capability bundles, and (when supported) gateway-tokens. Per
  // docs/WAVES.md §6.5 + docs/SUBSTRATE-V1.md §3.10:
  //
  //   1. SVID rotation interval (default 24h; 1h ≤ x ≤ 168h). The
  //      Wave 4 controller polls SPIRE for SVID metadata and calls
  //      `MockIdentityWatcher.maybeRotate(...)` per SVID; on
  //      `'rotated'` the watcher fires both `keyrotation.svid_rotated`
  //      (the policy decision) and `identity.rotation` (the
  //      underlying rotation event).
  //
  //   2. Capability bundle TTL policy (default 1h short-running, up
  //      to min(24h, runConfig.timeoutSeconds + 300s) for long
  //      tasks). Wired into Wave 2's `mintCapabilityForTask` via the
  //      additive `ttlPolicy` input — when set, the issuer applies
  //      the policy + returns the resolved tier; when unset, the
  //      legacy v0.3.0 heuristic applies (forward-compat).
  //
  //   3. Gateway-token rotation (per docs/GATEWAY-CONTRACT.md §4).
  //      Scheduled (24h cadence default) call into the gateway's
  //      `POST /v1/admin/keys/rotate` endpoint. 404 → graceful no-op
  //      + `keyrotation.gateway_unsupported` audit event. Substrate
  //      gracefully handles a gateway behind on the contract version.
  //
  // DEFAULT-OFF for gradual roll-out — existing installs continue
  // to work unchanged when KAGENT_KEYROTATION_ENABLED is unset.
  // Sub-flag KAGENT_KEYROTATION_GATEWAY_ENABLED gates the gateway
  // rotation cadence independently.
  if (keyRotationEnabled) {
    const svidIntervalRaw = normalizeOptionalEnv(
      process.env.KAGENT_KEYROTATION_SVID_INTERVAL_HOURS,
    );
    const svidIntervalHours =
      svidIntervalRaw !== undefined ? Number.parseFloat(svidIntervalRaw) : undefined;
    let svidPolicy: ReturnType<typeof resolveSvidRotationPolicy>;
    try {
      svidPolicy = resolveSvidRotationPolicy(
        svidIntervalHours !== undefined ? { intervalHours: svidIntervalHours } : {},
      );
    } catch (err) {
      console.error(
        '[kagent-operator] keyrotation: SVID interval policy invalid (refusing boot):',
        err,
      );
      throw err;
    }
    const capPolicy = capTtlPolicy ?? resolveCapTtlPolicyFromEnv(process.env);
    console.log(
      `[kagent-operator] KeyRotation policies: svid=${svidPolicy.intervalSeconds.toString()}s, cap.short=${capPolicy.shortTtlSeconds.toString()}s, cap.longGrace=${capPolicy.longTtlGraceSeconds.toString()}s`,
    );
    // The cap-issuer + identity watcher consume these via additive
    // input fields (`ttlPolicy` on `MintCapForTaskInput`,
    // `policy` on `MaybeRotateInput`). Wiring those callsites lives
    // in the reconciler; v0.5.4 ships the policies + the watcher
    // method. `capPolicy` is now threaded through ReconcileDeps so
    // every minted per-task cap gets the same resolved TTL policy.
    void svidPolicy;

    // Gateway-token rotation cadence — independently flagged.
    if (process.env.KAGENT_KEYROTATION_GATEWAY_ENABLED === 'true') {
      const gatewayUrl = normalizeOptionalEnv(process.env.KAGENT_KEYROTATION_GATEWAY_URL);
      const adminToken = normalizeOptionalEnv(process.env.KAGENT_KEYROTATION_GATEWAY_ADMIN_TOKEN);
      const intervalHoursRaw = normalizeOptionalEnv(
        process.env.KAGENT_KEYROTATION_GATEWAY_INTERVAL_HOURS,
      );
      if (gatewayUrl === undefined || adminToken === undefined) {
        console.warn(
          '[kagent-operator] KAGENT_KEYROTATION_GATEWAY_ENABLED=true but URL or admin token missing; gateway rotation NOT scheduled',
        );
      } else {
        const intervalMs =
          intervalHoursRaw !== undefined
            ? Math.floor(Number.parseFloat(intervalHoursRaw) * 60 * 60 * 1000)
            : 24 * 60 * 60 * 1000;
        const scheduled = scheduleGatewayRotation({
          gatewayUrl,
          adminToken,
          intervalMs,
          onOutcome: async (outcome) => {
            if (auditPublisher === undefined) return;
            try {
              if (outcome.kind === 'rotated') {
                await auditPublisher.publish(
                  makeEvent({
                    source: 'kagent.knuteson.io/operator',
                    subject: `gateway/${gatewayUrl}`,
                    type: 'keyrotation.gateway_rotated',
                    data: {
                      gatewayUrl,
                      rotationId: outcome.rotationId,
                      rotatedAt: outcome.observedAt.toISOString(),
                    },
                  }),
                );
              } else if (outcome.kind === 'unsupported') {
                await auditPublisher.publish(
                  makeEvent({
                    source: 'kagent.knuteson.io/operator',
                    subject: `gateway/${gatewayUrl}`,
                    type: 'keyrotation.gateway_unsupported',
                    data: {
                      gatewayUrl,
                      status: outcome.status,
                      observedAt: outcome.observedAt.toISOString(),
                    },
                  }),
                );
              } else {
                console.warn(
                  '[kagent-operator] keyrotation gateway transient_error:',
                  outcome.reason,
                );
              }
            } catch (err) {
              console.warn('[kagent-operator] keyrotation audit publish failed:', err);
            }
          },
        });
        console.log(
          `[kagent-operator] KeyRotation gateway scheduler started (intervalMs=${intervalMs.toString()})`,
        );
        const previous = onShutdownExtra;
        onShutdownExtra = async (): Promise<void> => {
          try {
            scheduled.stop();
          } catch (err) {
            console.error('[kagent-operator] keyrotation gateway scheduler stop failed:', err);
          }
          if (previous !== undefined) await previous();
        };
      }
    } else {
      console.log(
        '[kagent-operator] keyrotation gateway scheduler disabled (set KAGENT_KEYROTATION_GATEWAY_ENABLED=true)',
      );
    }
  } else {
    console.log(
      '[kagent-operator] keyrotation disabled (set KAGENT_KEYROTATION_ENABLED=true to enable Wave 4 SVID + cap TTL + gateway-token rotation)',
    );
  }
}

function resolveCapTtlPolicyFromEnv(env: NodeJS.ProcessEnv): CapTtlPolicy {
  const capShortTtlRaw = normalizeOptionalEnv(env.KAGENT_KEYROTATION_CAP_SHORT_TTL_MINUTES);
  const capLongGraceRaw = normalizeOptionalEnv(env.KAGENT_KEYROTATION_CAP_LONG_GRACE_SECONDS);
  const input: { shortTtlMinutes?: number; longTtlGraceSeconds?: number } = {};
  if (capShortTtlRaw !== undefined) input.shortTtlMinutes = Number.parseFloat(capShortTtlRaw);
  if (capLongGraceRaw !== undefined) input.longTtlGraceSeconds = Number.parseFloat(capLongGraceRaw);
  try {
    return resolveCapTtlPolicy(input);
  } catch (err) {
    console.error('[kagent-operator] keyrotation: cap TTL policy invalid (refusing boot):', err);
    throw err;
  }
}

function normalizeOptionalEnv(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * v0.1.7-rig.2 — operator-side Langfuse prompt fetcher. Mirror of
 * `packages/agent-pod/src/main.ts:buildLangfusePromptFetcher`. Inlined
 * here rather than imported because the operator's runtime image does
 * NOT bundle the agent-pod package (and shouldn't — a 5x size hit just
 * for a single GET).
 *
 * Returns `undefined` when KAGENT_LANGFUSE_HOST or the public/secret
 * key is unset; the verifier's llmJudge path then refuses with
 * `verifier_misconfig:langfuse_unconfigured`.
 *
 * Calls Langfuse v2 prompt API:
 *   GET {host}/api/public/v2/prompts/{name}[?version=N]
 *   Authorization: Basic base64(public:secret)
 *
 * Only `type: 'text'` prompts are supported (single-string body); the
 * agent-pod's fetcher has the same constraint.
 */
export function buildLangfusePromptFetcherForOperator(
  env: Readonly<Record<string, string | undefined>>,
): FetchPromptFn | undefined {
  const host = env.KAGENT_LANGFUSE_HOST;
  const publicKey = env.KAGENT_LANGFUSE_PUBLIC_KEY;
  const secretKey = env.KAGENT_LANGFUSE_SECRET_KEY;
  if (
    typeof host !== 'string' ||
    host.length === 0 ||
    typeof publicKey !== 'string' ||
    publicKey.length === 0 ||
    typeof secretKey !== 'string' ||
    secretKey.length === 0
  ) {
    return undefined;
  }
  const basicAuth = Buffer.from(`${publicKey}:${secretKey}`, 'utf8').toString('base64');
  const baseUrl = host.replace(/\/+$/, '');
  return async (name: string, version?: number): Promise<string> => {
    const qs = version !== undefined ? `?version=${String(version)}` : '';
    const url = `${baseUrl}/api/public/v2/prompts/${encodeURIComponent(name)}${qs}`;
    const res = await fetch(url, {
      headers: {
        authorization: `Basic ${basicAuth}`,
        accept: 'application/json',
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      // M13 — surface the HTTP status on the thrown error so the
      // verifier's `retryTransient` helper can classify 502/503/504 as
      // retriable. Prior shape was an opaque message-only Error which
      // looked permanent to the retry layer.
      const err = new Error(
        `Langfuse GET ${url} returned ${String(res.status)}: ${await res.text().catch(() => '<no body>')}`,
      ) as Error & { status?: number };
      err.status = res.status;
      throw err;
    }
    const body = (await res.json()) as { type?: string; prompt?: unknown };
    if (body.type !== 'text') {
      // M13 — structured marker so the verifier returns
      // `langfuse_wrong_prompt_type` rather than the generic
      // `langfuse_fetch_failed`. Operators investigating a verifier
      // failure get an actionable reason without having to read pod
      // logs.
      const err = new Error(
        `Langfuse prompt "${name}" has type="${String(body.type)}"; only text prompts are supported by the verifier`,
      ) as Error & { kagentLangfuseReason?: string };
      err.kagentLangfuseReason = 'wrong_prompt_type';
      throw err;
    }
    if (typeof body.prompt !== 'string') {
      throw new Error(`Langfuse prompt "${name}" body is not a string (got ${typeof body.prompt})`);
    }
    return body.prompt;
  };
}

function isK8sNotFound(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false;
  const e = err as Record<string, unknown>;
  if (e.code === 404 || e.statusCode === 404) return true;
  if (typeof e.body === 'object' && e.body !== null) {
    const body = e.body as Record<string, unknown>;
    return body.code === 404;
  }
  return false;
}

// Only run main() when this module is the entrypoint — unit tests
// import buildHandler() and friends without booting K8s.
const isDirectInvocation =
  typeof process.argv[1] === 'string' &&
  import.meta.url === new URL(`file://${process.argv[1]}`).href;

if (isDirectInvocation) {
  main().catch((err: unknown) => {
    console.error('[kagent-operator] fatal:', err);
    process.exit(1);
  });
}
