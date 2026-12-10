/**
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Chris Knuteson
 */

/**
 * Trace contract — `TraceEntry` schema (D-18), `TraceSink` interface (D-19/D-31),
 * and three pure-fn ports from the source repo's tracing module.
 *
 * `TraceEntry.schema_version` lives on EACH entry (not just an envelope) so
 * the Phase 6 JSONL sink supports mixed-version rotation and the M3 Langfuse
 * ingester handles migrations cleanly.
 *
 * `TraceSink` is the M3 integration slot for Langfuse / OpenTelemetry / AgentOps —
 * Phase 6 ships the local sinks (`StdoutSink`, `JsonlFileSink` per OBS-01/02);
 * M3 adds networked sinks against the same surface.
 *
 * The pure helpers (`estimateTokens`, `truncateForStorage`, `truncateMessages`)
 * port verbatim from the source repo's tracing module. The `TraceCollector`
 * factory pattern is reference-only — the executor inlines collector state into
 * `AgentExecutor.run()` per the loop pseudocode (D-14). Source DB-write helpers
 * (`persistSingleTrace`, `persistTraces`) DO NOT port — D-28 replaces with
 * `TraceSink.emit()` fan-out.
 */

import type { ChatMessage } from './llm-client.js';

/**
 * Trace entry — D-18.
 *
 * Snake_case field names match the on-wire JSONL format Phase 6 writes; the
 * literal `schema_version: '1'` lets sinks rotate when the schema bumps.
 * Per-trace-type fields are optional in the union shape — the executor only
 * populates the fields relevant to `trace_type`.
 */
export interface TraceEntry {
  /** Schema version literal. Bump when fields change semantically; never reuse. */
  schema_version: '1';
  /** Per-run correlation id. Matches `ExecutionResult.runId`. */
  run_id: string;
  /** Monotonic sequence within the run; assigned by the executor. */
  sequence: number;
  /**
   * Discriminator.
   *
   * `'run_complete'` is the post-loop finalization entry: emitted ONCE
   * per run, just before sinks are flushed, carrying final-state data
   * sinks need to seal their root-of-run representation (Langfuse
   * trace output, total token usage, terminal status). Sinks that
   * don't model a per-run lifecycle ignore it; OtelTraceSink stamps
   * the trace-level Langfuse fields onto the root span and ends it.
   */
  trace_type:
    | 'llm_call'
    | 'tool_call'
    | 'iteration_boundary'
    | 'run_complete'
    | 'operation_started';
  /** Instant durable marker emitted before invoking a provider. */
  operation_kind?: 'llm_call' | 'tool_call';
  operation_id?: string;
  /** Unix milliseconds when the trace was emitted. */
  timestamp_ms: number;
  /** Operation duration in ms; 0 for `iteration_boundary` and `run_complete` (instantaneous). */
  latency_ms: number;
  /** M2 delegation forward-compat slot (D-29). Always undefined in M1. */
  parent_run_id?: string;

  // ─── llm_call fields ───────────────────────────────────────────────
  /** Model id used for the call. */
  model?: string;
  /** Truncated stringification of the request messages (`truncateMessages`). */
  input_messages?: string;
  /** Final content from the model (bounded by diagnostic capture). */
  output_content?: string;
  /** Optional chain-of-thought reasoning emitted by the model (bounded by diagnostic capture). */
  output_reasoning?: string;
  /** JSON-stringified tool_calls (if any). */
  output_tool_calls?: string;
  /** Estimated input tokens. May be backend-reported or `estimateTokens` fallback. */
  input_tokens_est?: number;
  /** Estimated output tokens. */
  output_tokens_est?: number;
  /**
   * Audit-rev2 NM6 follow-up — provenance marker for `input_tokens_est`
   * and `output_tokens_est`. Two values:
   *
   *   - `'reported'`: the LLM gateway / backend supplied
   *     `ChatResult.usage.{inputTokens, outputTokens}` and the trace
   *     entry's token fields reflect those numbers verbatim.
   *   - `'estimate'`: the gateway omitted usage; the executor fell
   *     back to `estimateTokens` (chars/4 heuristic, defined below in
   *     this module by that name).
   *     Per docs/CONTEXT-AWARENESS.md §8 the heuristic is 20–40% off
   *     depending on tokenization. The 5% margin between Piece 3's
   *     safety-net (95%) and the upstream's hard 100% reject absorbs
   *     most of that drift, but operators triaging a context-window
   *     incident need to see this marker to know whether the cumulative
   *     budget readings are precise or approximated.
   *
   * Optional for back-compat with v0.1.8 traces (which carried no
   * marker). Present on `llm_call` entries from this fix forward.
   */
  usage_source?: 'reported' | 'estimate';
  /** Backend-reported cost in USD. `null` when no backend reported (D-16). */
  cost_usd?: number | null;
  /** Mapped stop reason (see `ChatResult.stopReason`). */
  stop_reason?: string;
  /** JSON-stringified array of tool names available for this call. */
  tools_available?: string;
  /**
   * 0-indexed retry attempt for the current LLM call.
   *
   * Populated on `llm_call` entries when the executor's 429-retry policy
   * issues more than one underlying `LLMClient.chat()` call for a single
   * loop iteration. `0` is the first attempt; `1`, `2`, ... are retries.
   *
   * Omitted (undefined) when the call did NOT trigger a retry — keeps the
   * existing single-attempt trace shape unchanged for the common path.
   * Failed-then-succeeded sequences emit one entry per attempt: each carries
   * the same `iteration` (via the surrounding `iteration_boundary`), but
   * monotonically increasing `sequence` and `retry_attempt`.
   */
  retry_attempt?: number;
  /**
   * Backoff delay in milliseconds the executor slept BEFORE this attempt.
   *
   * Populated only when `retry_attempt > 0`. Records what the executor
   * actually waited (post-Retry-After parse, post-default-schedule pick),
   * so observers can correlate retry pacing with downstream pressure
   * without re-deriving from timestamps.
   */
  retry_backoff_ms?: number;

  // ─── tool_call fields ──────────────────────────────────────────────
  /** Tool name dispatched. */
  tool_name?: string;
  /** Provider id that owned the tool (D-11 federation attribution). */
  tool_provider_id?: string;
  /** Truncated JSON-stringification of `ToolCall.args`. */
  tool_input?: string;
  /** The schema actually offered for this invocation. */
  tool_schema?: string;
  /** Truncated JSON-stringification of `ToolResult.content`. */
  tool_output?: string;
  /** Mirrors `ToolResult.isError`. */
  is_error?: boolean;

  // ─── iteration_boundary fields ─────────────────────────────────────
  /** 0-indexed iteration number. */
  iteration?: number;

  // ─── run_complete fields ───────────────────────────────────────────
  /**
   * Final assistant content from the run; mirror of `ExecutionResult.finalContent`.
   * Subject to {@link ContentMode} truncation when consumed by `OtelTraceSink`.
   */
  final_content?: string | null;
  /** Mirror of `ExecutionResult.status` (`completed | failed | timeout | budget_exceeded | cancelled`). */
  final_status?: string;
  /** Mirror of `ExecutionResult.budget.cumulativeInputTokens`. */
  cumulative_input_tokens?: number;
  /** Mirror of `ExecutionResult.budget.cumulativeOutputTokens`. */
  cumulative_output_tokens?: number;
  /** Mirror of `ExecutionResult.budget.cumulativeCostUsd` (`null` when no backend reported cost). */
  cumulative_cost_usd?: number | null;
  /** Mirror of `ExecutionResult.hitIterationCap`. */
  hit_iteration_cap?: boolean;

  /** Surface for caught exceptions; populated when an LLM or tool call threw. */
  error?: string;
}

/**
 * Pluggable sink for trace events — D-19 / D-31.
 *
 * Executor fans out every emitted `TraceEntry` to every registered sink.
 * `emit()` is required; `flush()` + `close()` are OPTIONAL — sinks that
 * buffer (e.g., a future Langfuse batched sink) implement them, sinks
 * that write per-event (e.g., a stdout pretty-printer) skip both.
 *
 * Sinks SHOULD NOT throw from `emit()` — the executor swallows sink errors
 * to keep the run loop alive. A sink that needs to surface errors writes
 * to its own channel (stderr, in-memory error queue, etc.).
 */
export interface TraceSink {
  emit(entry: TraceEntry): void | Promise<void>;
  flush?(): Promise<void>;
  close?(): Promise<void>;
}

/**
 * Rough token estimate — D-20 fallback.
 *
 * `~chars/4` estimate (rounded up — `Math.ceil` to the next 4-char block).
 * Used by the executor when `LLMClient.chat()` returns
 * `ChatResult.usage = undefined` (D-16). Backend-reported counts always
 * win over this estimate.
 *
 * Verbatim port from the source repo's tracing module.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Truncate long strings for trace storage — D-20.
 *
 * Keeps the first 500 characters + a marker noting omitted-char count +
 * the last 200 characters. Default `maxChars = 700` matches the source
 * repo's pattern; consumers can override per-call.
 *
 * Coerces non-string input to a string at the boundary — trace recording
 * MUST NOT crash the run loop (mirrors the "sinks SHOULD NOT throw"
 * invariant on `TraceSink.emit`). Upstream type contracts (`ChatResult.content`
 * is `string`) can be violated by a misbehaving backend or adapter; this
 * helper degrades gracefully via `JSON.stringify` so traces stay structured
 * and the executor keeps running.
 */
export function truncateForStorage(text: string, maxChars = 700): string {
  const s = typeof text === 'string' ? text : safeStringify(text);
  if (s.length <= maxChars) return s;
  const head = s.slice(0, 500);
  const tail = s.slice(-200);
  return `${head}\n...[truncated ${s.length - 700} chars]...\n${tail}`;
}

function safeStringify(value: unknown): string {
  if (value == null) return '';
  try {
    return JSON.stringify(value) ?? '[unserializable]';
  } catch {
    return '[unserializable]';
  }
}

/**
 * Truncate a chat-message array for trace storage — D-20.
 *
 * Maps each message to `{role, content}` (drops `tool_calls`, `tool_call_id`,
 * `name` — those land in dedicated trace fields), truncates each `content`
 * via `truncateForStorage`, then `JSON.stringify`s the array.
 *
 * Verbatim port from the source repo's tracing module, with the parameter
 * type narrowed from loose `Array<{role, content}>` to `readonly ChatMessage[]`.
 */
export function truncateMessages(messages: readonly ChatMessage[]): string {
  const truncated = messages.map((m) => ({
    role: m.role,
    content: truncateForStorage(m.content || ''),
  }));
  return JSON.stringify(truncated);
}
