/**
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Chris Knuteson
 */

/**
 * `AgentExecutor` — vendor-agnostic tool-use loop.
 *
 * Composes Phase 2's `AgentRegistry` with Wave 1's `LLMClient`,
 * `ToolProviderRegistry`, and `TraceSink`s into a deterministic
 * iteration-capped loop. Ships the INSTRUMENTATION (RunBudget,
 * in-memory trace accumulator, AbortSignal propagation) that M2
 * will hang structural enforcement on (budget cap;
 * gate at the band).
 *
 * Loop semantics match D-14 + RESEARCH §3 pseudocode verbatim. Loop body
 * ports `../project_tracker/.../run-lifecycle.ts:373-579` per RESEARCH §1's
 * line-by-line audit; explicitly omits framework-drift drops D-23..D-28
 * (no-tool-call retry, verdict capture, summary follow-up, mid-stream
 * dispatch, provider branching, DB persistence).
 *
 * Five invariants (RESEARCH §3 + D-14):
 *
 * 1. Sequence numbers are monotonic across the entire run (one `seq`
 *    counter shared by `llm_call`, `tool_call`, `iteration_boundary`).
 * 2. `signal.aborted` is checked at FIVE points: top of iteration; after
 *    LLM call; after each tool call; between tool calls in same iteration;
 *    inside catch arms of LLM and tool errors.
 * 3. Budget never enforces; it inspects. Consumer-set `tokenLimit` /
 *    `costLimitUsd` opt into structural exit.
 * 4. `cumulativeCostUsd` stays `null` until ANY backend reports cost;
 *    after first non-null `costUsd`, it accumulates as a number even
 *    across subsequent null reports.
 * 5. Iteration-cap exit produces `status='completed'`, `hitIterationCap=true`
 *    (NOT a failure status).
 */

import type { AgentRegistry } from './registry.js';
import type {
  LLMClient,
  ChatMessage,
  ChatRequest,
  ChatResult,
  ClientContext,
  ToolCall,
} from './llm-client.js';
import { malformedToolArgs } from './llm-client.js';
import type {
  ToolProvider,
  ToolResult,
  ToolInvocationContext,
  ToolDescriptor,
} from './tool-provider.js';
import { ToolProviderRegistry } from './tool-provider.js';
import type { TraceEntry, TraceSink } from './trace.js';
import { estimateTokens } from './trace.js';
import { captureDiagnostic, captureSchemaDiagnostic } from './diagnostic-capture.js';

/** Body prefix of the substrate's terminal context-window refusal (status 0). */
const CONTEXT_REFUSAL_PREFIX = 'context_window_substrate_refused';

/**
 * Cap on operator messages entering the conversation per loop iteration.
 * The remainder of a `pollOperatorInput` drain carries to the next call.
 */
const OPERATOR_INPUT_PER_TURN = 4;
import {
  AgentNotFoundError,
  NoLLMClientError,
  InvalidConfigError,
  LLMClientHttpError,
  LLMClientAbortError,
} from './errors.js';
import { randomUUID } from 'node:crypto';

// =====================================================================
// 429/0-retry policy (resilience for AIMD at-cap rejections and transient transport failures)
// =====================================================================

/**
 * Default retry schedule — 1s / 2s / 5s / 10s / 20s / 30s, the last reused.
 *
 * Index 0 is the wait BEFORE retry attempt 1; index 1 is the wait BEFORE
 * retry attempt 2; etc. The schedule is a `readonly number[]` so it cannot
 * be mutated through the public type surface.
 *
 * Sized for one shared local model, not for a burst: a 429 here means another
 * agent's turn holds the GPU, and a turn on a 100B-class model runs minutes.
 * The earlier 200/800/3200ms with two retries gave up inside a second, so
 * every scheduled run that started while a long run was in flight failed at
 * its first call. With `maxRetries=40` the wait tops out near twenty minutes,
 * inside any run's own timeout, and `Retry-After` still wins per attempt.
 */
const DEFAULT_BACKOFF_SCHEDULE: readonly number[] = [1_000, 2_000, 5_000, 10_000, 20_000, 30_000];

/** Default retry cap — original attempt + 40 retries, ~20 minutes of waiting worst-case. */
const DEFAULT_MAX_RETRIES = 40;

/**
 * Upper bound on a per-attempt backoff sleep — covers both
 * `Retry-After` values and (defensively) the local schedule.
 *
 * Rationale (audit-rev2 C2 §3 NH2): a gateway returning
 * `Retry-After: 600` (10 minutes) or `Retry-After: 3600` (1 hour)
 * — whether through misconfiguration, queue-spillover, or
 * adversarial intent — must not be allowed to wedge a pod for that
 * duration. 30s is comfortably below typical `terminationGracePeriodSeconds`
 * (60–120s) and well above the gateway's default backoff window
 * (~3.2s tail). Set in ms to match the rest of the schedule.
 */
const RETRY_AFTER_MAX_MS = 30_000;

/**
 * Retry policy applied around every `LLMClient.chat()` call.
 *
 * Triggers on `LLMClientHttpError` with `status === 429` — the LLM gateway's
 * "absorb a burst via backoff" signal (AIMD at-cap) — or 502/503/504 (the
 * backend was not there for this one call; on a single local GPU that is a
 * reload or a long generation, not an outage) — OR `status === 0`
 * (transport failures from a rejected `fetch`: connection reset, DNS, a socket
 * closed mid-request), provided the error's `body` does not start with
 * `CONTEXT_REFUSAL_PREFIX`. Other 5xx errors, protocol errors, and abort
 * errors propagate immediately. This is by design: folding 5xx into the same
 * path would mask transport-level outages that should fail loud, while 429 and
 * an unprefixed status-0 transport rejection are both genuinely transient.
 *
 * `Retry-After` (when present on the error via `LLMClientHttpError.retryAfterSec`)
 * wins over the local `backoffSchedule` so the gateway's preferred pacing is
 * authoritative; the schedule is the fallback when the upstream omits the hint.
 *
 * `sleep` is injected for testability — production omits it (defaults to a
 * `setTimeout`-backed promise). Tests pass a fake to assert the exact
 * backoff sequence without consuming wall-clock seconds.
 */
export interface RetryPolicy {
  /**
   * Maximum retries AFTER the original attempt; original + maxRetries = total round-trips.
   *
   * Default: `40` (about twenty minutes of waiting on the default schedule).
   * Set to `0` to disable retry entirely (429 and status 0 fail immediately).
   * MUST be a non-negative integer.
   */
  maxRetries?: number;
  /**
   * Backoff delays in ms BEFORE each retry attempt. `[i]` is the wait before
   * retry `i+1`. Default: `[1000, 2000, 5000, 10000, 20000, 30000]`.
   *
   * If the schedule has fewer entries than `maxRetries`, the last entry is
   * reused for any further retry (a defensive fallback rather than throwing
   * on a config mismatch). When the upstream `Retry-After` is present on
   * the 429, that wins over this schedule.
   */
  backoffSchedule?: readonly number[];
  /**
   * Sleep injection slot — defaults to `setTimeout`-backed Promise.
   *
   * Tests inject a fake to assert the backoff sequence without burning
   * wall-clock seconds. Production callers omit this; the executor's
   * default sleeps via a `globalThis.setTimeout` Promise wrapper.
   */
  sleep?: (ms: number) => Promise<void>;
}

/** Five terminal statuses — D-21. */
export type TerminalStatus = 'completed' | 'failed' | 'timeout' | 'budget_exceeded' | 'cancelled';

/**
 * Per-run budget surface — D-16.
 *
 * Inspectable, not enforced (D-17). M2's band reads `cumulativeCostUsd` and
 * `tokenLimit` to make structural deny decisions before dispatch .
 */
export interface RunBudget {
  /** Sum of input tokens across every LLM call in the run. */
  cumulativeInputTokens: number;
  /** Sum of output tokens across every LLM call in the run. */
  cumulativeOutputTokens: number;
  /**
   * Input + output tokens of the most recent LLM call: the size of the
   * conversation the NEXT call will send (every call re-sends the whole
   * history, so the cumulative sums above grow ~quadratically with the
   * iteration count and say nothing about context-window pressure).
   * Undefined until the first call returns.
   */
  contextTokens?: number;
  /** Sum of backend-reported cost in USD; `null` when no backend in the run reported any cost. */
  cumulativeCostUsd: number | null;
  /** Optional cap; if set and exceeded, executor exits with `status='budget_exceeded'`. */
  tokenLimit?: number;
  /** Optional cap; same exit semantics as `tokenLimit`. */
  costLimitUsd?: number;
  /**
   * v0.1.9 / context-awareness slate (docs/CONTEXT-AWARENESS.md §4.3).
   *
   * The model's context-window size in tokens, when known. Read
   * operator-side from `agent.modelClasses[<class>].contextWindowTokens`,
   * projected onto the agent-pod via `KAGENT_AGENT_MODEL_CONTEXT_WINDOW`,
   * and threaded through `runner.ts` into the executor. When undefined,
   * the substrate-side safety-net (Piece 3, `chatWithRetry` pre-call
   * check) and the `context_pressure_ignored` detector (Piece 4) are
   * no-ops — preserving v0.1.8 behavior for classes whose chart entry
   * omits `contextWindowTokens`.
   *
   * Distinct from `tokenLimit` (which is a per-task user cap conventionally
   * set lower than the model window). Both can be set; the safety-net
   * fires on whichever budget hits its threshold first.
   */
  contextWindowTokens?: number;
}

/**
 * Result of `AgentExecutor.run()` — D-22.
 *
 * Resolves on every expected failure mode (`status` carries the kind);
 * exceptions reserved for programmer errors (`AgentNotFoundError`,
 * `NoLLMClientError`, `InvalidConfigError`).
 */
export interface ExecutionResult {
  /** Caller-supplied or auto-generated run id. Matches `TraceEntry.run_id`. */
  runId: string;
  /** Terminal status. `'cancelled'` triggers via AbortSignal; `'timeout'` reserved for future use. */
  status: TerminalStatus;
  /** Final assistant content; null when loop exited without a final text response. */
  finalContent: string | null;
  /** True iff the loop ran the full `maxIterations` and its answer turn returned no text. */
  hitIterationCap: boolean;
  /** Cumulative budget snapshot at exit. */
  budget: RunBudget;
  /** Ordered trace entries. Always populated regardless of sinks count. */
  traces: TraceEntry[];
  /** Populated only when `status === 'failed'`. */
  error?: { message: string; cause?: unknown };
}

/**
 * Per-call input to `AgentExecutor.run()`.
 *
 * `signal` is the consumer-owned cancellation handle. To compose with a
 * timeout, use Node 22's native `AbortSignal.any([userSignal, AbortSignal.timeout(ms)])`.
 */
export interface RunInput<TType extends string = string> {
  /** Agent type to look up in the registry. */
  agentType: TType;
  /** Initial conversation history. Executor prepends `agentDef.systemPrompt` if set. */
  messages: ChatMessage[];
  /** Optional caller-supplied run id. Auto-generated via `randomUUID()` if omitted. */
  runId?: string;
  /**
   * Override the constructor's `defaultMaxIterations` (which itself defaults to 30).
   * A run that uses every iteration gets one more, tool-less call to answer (ANSWER_TURN_NOTE).
   */
  maxIterations?: number;
  /**
   * A turn the model wants to end without having called any tool gets this
   * text back once, as a user message, and the model answers again; that
   * second answer is the reply. This gives a tool-less narrative one chance
   * to inspect evidence while leaving a tool-using model's answer final.
   * Counts as an iteration.
   */
  selfCheck?: string;
  /** Per-run token cap. Exceeding triggers `status='budget_exceeded'`. */
  tokenLimit?: number;
  /** Per-run USD cost cap. Exceeding triggers `status='budget_exceeded'`. */
  costLimitUsd?: number;
  /**
   * v0.1.9 / context-awareness slate (docs/CONTEXT-AWARENESS.md §4.3).
   *
   * The model's context-window size in tokens, when known. Mirrored verbatim
   * onto `RunBudget.contextWindowTokens` so the safety-net (Piece 3) and the
   * `context_pressure_ignored` detector (Piece 4) read one source. Threaded
   * by `runner.ts` from the `KAGENT_AGENT_MODEL_CONTEXT_WINDOW` env var the
   * operator projects onto every spawned pod (per docs/CONTEXT-AWARENESS.md
   * §4.1).
   *
   * When undefined, all four context-awareness pieces degrade to no-op —
   * back-compat for v0.1.8 deployments / modelClass entries without a
   * declared window.
   */
  contextWindowTokens?: number;
  /**
   * v0.1.9 / context-awareness slate (docs/CONTEXT-AWARENESS.md §4.5).
   *
   * Fraction of `contextWindowTokens` at which the executor refuses the
   * NEXT LLM call with a substrate-side
   * `LLMClientHttpError(0, 'context_window_substrate_refused: ...')`.
   * MUST be in `(0, 1]`. Defaults to `0.95` per the contract.
   *
   * Validated at the top of `run()` — out-of-range values throw
   * `InvalidConfigError` so misconfiguration surfaces fail-FAST instead
   * of as a silent no-op. Has no effect when `contextWindowTokens` is
   * undefined (the safety-net is gated on both fields being set).
   */
  contextSafetyThreshold?: number;
  /**
   * v0.1.9 / context-awareness slate (NB1 fix; see
   * docs/CONTEXT-AWARENESS.md §4.4).
   *
   * Optional one-shot callback invoked exactly once at the start of
   * `run()`, immediately after the executor allocates the run's
   * `RunBudget`. The callback receives the live mutable budget object —
   * the SAME reference the loop accumulates input/output tokens onto
   * — so callers (typically the agent-pod's `main.ts`) can hand that
   * reference into a `tokenUtilizationSnapshot` thunk wired through
   * `defineGetMyContext`. The thunk reads `cumulativeInputTokens` +
   * `cumulativeOutputTokens` at TOOL-CALL time (not construction
   * time), which is the only correct moment because the loop mutates
   * those fields after every successful chat() call.
   *
   * Without this hook the production wiring of `get_my_context` had
   * no way to thread the live budget into the tool's deps, so
   * `tokenUtilizationSnapshot` always fell back to `{ used: 0,
   * modelWindow: null }` and the LLM read `percentage: null` —
   * making the v0.1.9 marquee "agent-managed context handling"
   * feature inert. See audit `evidence/audit-rev2/C2.md` §2 NB1.
   *
   * Tests that don't need live token introspection omit the field;
   * tests that need it inject a callback that records the budget into
   * a closure-shared variable (mirroring the production pattern in
   * `main.ts`).
   */
  onBudgetReady?: (budget: RunBudget) => void;
  /**
   * Advisory wall-clock budget for tool-result notes. The caller supplies the
   * same origin and duration as its hard timeout; this does not arm a timer
   * or change cancellation. Omit to retain turn-only guidance.
   */
  timeBudget?: { readonly startedAtMs: number; readonly timeoutMs: number };
  /** Caller-owned cancellation signal. */
  signal?: AbortSignal;
  /**
   * Optional operator-input source. Drained at the top of each loop iteration
   * (after the abort check, before the answer-turn note) and appended as user
   * messages "[operator message] <text>", at most OPERATOR_INPUT_PER_TURN per
   * turn; the rest carries to the next call. A rejected poll is logged and
   * skipped; an absent source is a no-op.
   */
  pollOperatorInput?: () => Promise<string[]>;
}

/**
 * Constructor options for `AgentExecutor`.
 *
 * `toolProviders` is wrapped into a `ToolProviderRegistry` internally.
 * `sinks` defaults to empty (in-memory `traces` is always populated regardless).
 * `defaultMaxIterations` defaults to 30.
 */
export interface AgentExecutorOptions<
  TType extends string = string,
  TPhase extends string = string,
> {
  registry: AgentRegistry<TType, TPhase>;
  llm: LLMClient;
  toolProviders?: readonly ToolProvider[];
  sinks?: readonly TraceSink[];
  defaultMaxIterations?: number;
  /**
   * Optional 429/0-retry policy applied around every `LLMClient.chat()` call.
   *
   * Defaults: `{ maxRetries: 40, backoffSchedule: [1000, 2000, 5000, 10000, 20000, 30000] }`. Pass
   * `{ maxRetries: 0 }` to disable retry entirely. See `RetryPolicy`.
   */
  retryPolicy?: RetryPolicy;
  /**
   * Guards inside the loop against the two ways a run burns its budget
   * without producing an answer: the same tool called over and over, and
   * tool results so large that a handful of them fill the context.
   * Defaults are deliberately loose (see `DEFAULT_TOOL_GUARDS`); a guard
   * that fires replaces the tool result with an error the model can act
   * on ("answer with what you have"), never throws.
   */
  toolGuards?: ToolGuards;
}

export interface ToolGuards {
  /**
   * Same tool name + identical args: calls beyond this count are refused
   * until a different call succeeds and may change the observed state.
   */
  maxIdenticalCalls?: number;
  /**
   * Same tool name, any args: calls beyond this count in one run are refused.
   * Off unless set. A run is already bounded by `maxIterations`, its timeout,
   * the identical-call guard and the result cap; see `DEFAULT_TOOL_GUARDS`.
   */
  maxCallsPerTool?: number;
  /** Tool result text longer than this is elided in the middle before it enters the context. */
  maxToolResultChars?: number;
}

/**
 * No default `maxCallsPerTool`. It was 8 from 2026-09-02, sized for the
 * concierge's 12-iteration chat turn (two memory tools, seven calls each,
 * 206k tokens, no answer). What actually stopped that class was the
 * identical-call guard and the result cap. The constant then applied to every
 * run: on 2026-09-19 and -20 the fleet-auditor (30 iterations, one
 * general-purpose tool for every read and every write) was refused its 9th
 * call and could not post its audit, twice. Calling one tool many times with
 * different arguments is what a single-tool agent is supposed to do.
 *
 * The useful half of that guard was the nudge, not the refusal, and it belongs
 * to the run's turn budget: see `TURNS_LEFT_NOTE_AT`.
 */
export const DEFAULT_TOOL_GUARDS: {
  readonly maxIdenticalCalls: number;
  readonly maxCallsPerTool: number | undefined;
  readonly maxToolResultChars: number;
} = {
  maxIdenticalCalls: 4,
  maxCallsPerTool: undefined,
  maxToolResultChars: 16_000,
};

/**
 * Context compaction. A long run's conversation outgrows the model's window
 * (80 turns of 16k-char tool results is several times a 131k window) and the
 * backend answers 400, which no retry fixes. Before every call, when the
 * estimated prompt passes `COMPACT_AT` of the window, older tool
 * results are replaced with a one-line stub, largest first, until the estimate
 * is under `COMPACT_TO`; the newest `KEEP_RECENT_TOOL_RESULTS` tool results,
 * and every system, user and assistant message, are left alone. This is
 * the "observation stub" policy, the one that kept every task passing in the
 * fleet's own compactproof measurement (2026-09-26-compactproof); the model
 * can re-run a tool it still needs.
 *
 * That pass alone cannot bound a long run: assistant text grows every turn, the
 * protected results can be large, and the substrate's 95% refusal also counts
 * the output reserve. 23 inventor runs (2026-10-05..12) died there after hours
 * of work. So when the request plus its reserve would pass `FIT_AT`, older
 * assistant text and the protected results go too, then the oldest whole
 * exchanges, down to `FIT_TO`; system and user messages and the latest
 * exchange always stay.
 */
export const COMPACT_AT = 0.78;
export const COMPACT_TO = 0.5;
export const KEEP_RECENT_TOOL_RESULTS = 12;
/** Under the 0.95 refusal line, with room for the estimate to be off. */
export const FIT_AT = 0.88;
export const FIT_TO = 0.75;
/**
 * Small tool results (e.g. compact status / memory_health readings) are skipped
 * during the prefix-preserving bulk pass so tiny high-signal readings survive
 * while bulky raw outputs are stubbed first.
 */
const COMPACT_SMALL_RESULT_CHARS = 1500;

/**
 * Chars-per-token is not four: the first run with compaction died at 114,948
 * real input tokens while the chars/4 estimate said the prompt was under 60%
 * of a 131k window, so the guess never fired. The loop measures the ratio
 * from the backend's own `usage.inputTokens` on each call and passes it in;
 * `DEFAULT_TOKENS_PER_CHAR` covers the calls before the first measurement.
 */
export const DEFAULT_TOKENS_PER_CHAR = 0.25;

/** What a message costs on the wire: its content, reasoning, and tool-call arguments. */
export function messageChars(m: ChatMessage): number {
  let n = m.content.length + 1;
  if (m.reasoning !== undefined) n += m.reasoning.length;
  for (const tc of m.tool_calls ?? []) n += JSON.stringify(tc.args ?? {}).length + tc.name.length;
  return n;
}

export function conversationChars(messages: readonly ChatMessage[]): number {
  return messages.reduce((n, m) => n + messageChars(m), 0);
}

const COMPACTED_ARGS_KEY = '__compacted';
/** Arguments shorter than this stay: a stub would not be smaller. */
const COMPACT_ARGS_OVER_CHARS = 500;

/**
 * Compacts in place; returns how many items were stubbed. Eligible items are
 * compacted in a KV-prefix-preserving order: bulky items (> 1500 chars) walk
 * backwards from newest-eligible toward oldest so the longest early prefix
 * (system + goal + initial findings) stays byte-identical and KV-cached while
 * the newest `KEEP_RECENT_TOOL_RESULTS` exchanges stay whole. Small eligible
 * items (<= 1500 chars, e.g. early status readings) are skipped unless the
 * prompt remains above `COMPACT_AT` after all bulky eligible items are stubbed.
 * Covers both tool results and the arguments of the assistant's own earlier
 * tool calls (the code and files it wrote, which a builder run accumulates by
 * the hundred kilobytes and which the first version never counted: 42
 * compactions and the prompt still climbed from 79k to 114k real tokens).
 * `lastInputTokens`, the backend's count for the previous call, is the truth
 * the estimate is checked against: compaction runs when either says the prompt
 * is past `COMPACT_AT`, and removes at least enough chars to bring that real
 * count under `COMPACT_TO`. `overhead` is what every request carries besides
 * the conversation: the tool schemas, and the output tokens it reserves, which
 * the refusal counts.
 */
export function compactConversation(
  messages: ChatMessage[],
  windowTokens: number,
  tokensPerChar: number = DEFAULT_TOKENS_PER_CHAR,
  lastInputTokens?: number,
  overhead: { readonly schemaChars?: number; readonly reserveTokens?: number } = {},
): number {
  const schemaChars = overhead.schemaChars ?? 0;
  const estimate = (): number =>
    Math.ceil((conversationChars(messages) + schemaChars) * tokensPerChar);
  const fits = (share: number): boolean =>
    estimate() + (overhead.reserveTokens ?? 0) <= share * windowTokens;
  const startChars = conversationChars(messages);
  const over = Math.max(estimate(), lastInputTokens ?? 0);
  if (over <= COMPACT_AT * windowTokens && fits(FIT_AT)) return 0;
  // Chars that must go so the real count lands under the target.
  const mustRemove = Math.max(0, (over - COMPACT_TO * windowTokens) / tokensPerChar);
  const bigArgs = (tc: ToolCall): boolean =>
    !(COMPACTED_ARGS_KEY in ((tc.args as object) ?? {})) &&
    JSON.stringify(tc.args ?? {}).length > COMPACT_ARGS_OVER_CHARS;
  const compactPreview = (raw: string): string => {
    const flat = raw.replace(/\s+/g, ' ').trim();
    if (flat.length === 0) return '';
    if (flat.length <= 220) return ` | preview: ${flat}`;
    return ` | preview: ${flat.slice(0, 140)} ... ${flat.slice(-80)}`;
  };
  // Stubs message i in place (its assistant text too when `text`); true if it shrank.
  const stub = (i: number, text: boolean): boolean => {
    const m = messages[i];
    if (m?.role === 'tool') {
      const label = m.name !== undefined ? ` of ${m.name}` : '';
      const preview = m.content.length > 600 ? compactPreview(m.content) : '';
      const content = `[compacted: an earlier tool result${label} (${String(m.content.length)} chars) was elided to fit the context window${preview}. Run the tool again if you still need it.]`;
      // A stub would not be smaller than a short result (or an existing stub).
      if (m.content.startsWith('[compacted') || content.length >= m.content.length) return false;
      messages[i] = { ...m, content };
      return true;
    }
    if (m?.role !== 'assistant') return false;
    const args = (m.tool_calls ?? []).some(bigArgs);
    const hasReasoning = typeof m.reasoning === 'string' && m.reasoning.length > 0;
    const prose =
      text && m.content.length > COMPACT_ARGS_OVER_CHARS && !m.content.startsWith('[compacted');
    if (!args && !prose && !hasReasoning) return false;
    const next: ChatMessage = {
      ...m,
      ...(prose && {
        content: `[compacted: earlier assistant text (${String(m.content.length)} chars) was elided to fit the context window.]`,
      }),
      ...(args && {
        tool_calls: (m.tool_calls ?? []).map((tc) => {
          const chars = JSON.stringify(tc.args ?? {}).length;
          return chars > COMPACT_ARGS_OVER_CHARS
            ? {
                ...tc,
                args: { [COMPACTED_ARGS_KEY]: `${String(chars)} chars of arguments elided` },
              }
            : tc;
        }),
      }),
    };
    if (hasReasoning) delete next.reasoning;
    messages[i] = next;
    return true;
  };
  // Protect the newest exchanges: the last KEEP_RECENT tool results and the calls that made them.
  const recentTools = messages
    .map((m, i) => (m.role === 'tool' ? i : -1))
    .filter((i) => i >= 0)
    .slice(-KEEP_RECENT_TOOL_RESULTS);
  const protectFrom = recentTools[0] !== undefined ? recentTools[0] - 1 : messages.length;
  let compacted = 0;
  if (over > COMPACT_AT * windowTokens) {
    // Prefix-preserving bulk compaction (KV-cache friendly + U-shaped attention):
    // Mutating message i invalidates the backend KV prefix cache from i..N while
    // keeping 0..i-1 100% cached. Walk eligible messages BACKWARDS from protectFrom - 1
    // down to 0, stubbing bulky items (> COMPACT_SMALL_RESULT_CHARS) first so:
    //   1. The longest possible early prefix (system + goal + initial orientation +
    //      early findings) stays BOTH intact and 100% KV-cached.
    //   2. Small high-signal readings (like a 291-char memory_health JSON, fleet
    //      post 4191) are skipped during the bulk pass and only touched if the
    //      prompt is still above COMPACT_AT after every bulky eligible item is
    //      stubbed (so protected recent exchanges sitting near COMPACT_TO never
    //      cause tiny early readings + early KV cache to be sacrificed).
    //   3. The newest KEEP_RECENT_TOOL_RESULTS exchanges stay whole.
    const size = messages.map(messageChars);
    const eligible = [...Array(protectFrom).keys()];
    const bulkyReverse = eligible
      .filter((i) => (size[i] ?? 0) > COMPACT_SMALL_RESULT_CHARS)
      .reverse();
    const restLargestReverse = eligible
      .filter((i) => (size[i] ?? 0) <= COMPACT_SMALL_RESULT_CHARS)
      .sort((a, b) => (size[b] ?? 0) - (size[a] ?? 0) || b - a);
    const safeRemove = Math.max(0, (over - COMPACT_AT * windowTokens) / tokensPerChar);
    const reachedTarget = (): boolean =>
      startChars - conversationChars(messages) >= mustRemove &&
      estimate() <= COMPACT_TO * windowTokens;
    for (const i of bulkyReverse) {
      if (!stub(i, false)) continue;
      compacted += 1;
      if (reachedTarget()) break;
    }
    const belowTrigger =
      startChars - conversationChars(messages) >= safeRemove &&
      estimate() <= COMPACT_AT * windowTokens;
    if (!belowTrigger) {
      for (const i of restLargestReverse) {
        if (!stub(i, false)) continue;
        compacted += 1;
        if (reachedTarget()) break;
      }
    }
  }
  if (!fits(FIT_AT)) {
    let latest = 0;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.role === 'assistant') {
        latest = i;
        break;
      }
    }
    // Stubs still cost a few hundred chars each, so a long enough run outgrows them.
    // Drop the oldest whole exchanges (a call stays with its results) after the
    // last user message, so roles still alternate around the gap.
    let from = 0;
    for (let i = latest - 1; i >= 0; i -= 1) {
      if (messages[i]?.role === 'user') {
        from = i + 1;
        break;
      }
    }
    const drop = (before: number): void => {
      while (!fits(FIT_TO)) {
        let start = from;
        while (start < before && messages[start]?.role !== 'assistant') start += 1;
        let end = start + 1;
        while (messages[end]?.role === 'tool') end += 1;
        if (start >= before || end > before) return;
        messages.splice(start, end - start);
        before -= end - start;
        latest -= end - start;
        compacted += end - start;
      }
    };
    // Already-stubbed old exchanges go first, so the newest results stay whole as
    // long as possible; then their text and results; then anything before the latest.
    drop(Math.min(protectFrom, latest));
    for (let i = 0; i < latest && !fits(FIT_TO); i += 1) if (stub(i, true)) compacted += 1;
    drop(latest);
  }
  return compacted;
}

/**
 * Tool-result guidance uses whichever budget runs out first. Save at halfway
 * through time or a long run's turns; finish with 15% of time or the existing
 * turn reserve left. Time is advisory: the caller still owns the hard timeout.
 */
export const TURNS_LEFT_NOTE_AT = 3;
export const TURNS_LEFT_NOTE_SHARE = 0.15;
/** Runs shorter than this get no turn-based halfway note: a chat turn is not a build. */
export const HALFWAY_NOTE_MIN_ITERATIONS = 20;

export function loopTurnNote(
  iteration: number,
  maxIterations: number,
  timeBudget?: { readonly elapsedMs: number; readonly timeoutMs: number },
): string {
  // `iteration` is 0-based and this turn is already spent.
  const turnsLeft = maxIterations - iteration - 1;
  const elapsedMs = Math.max(0, timeBudget?.elapsedMs ?? 0);
  const timeLeftMs =
    timeBudget === undefined ? undefined : Math.max(0, timeBudget.timeoutMs - elapsedMs);
  const timeNote =
    timeLeftMs === undefined ? '' : `, ${String(Math.floor(timeLeftMs / 1000))} seconds remaining`;
  const turnNo = `turn ${String(iteration + 1)} of ${String(maxIterations)}${timeNote}`;
  const noteAt = Math.max(TURNS_LEFT_NOTE_AT, Math.ceil(maxIterations * TURNS_LEFT_NOTE_SHARE));
  const finishTime =
    timeBudget !== undefined && elapsedMs >= timeBudget.timeoutMs * (1 - TURNS_LEFT_NOTE_SHARE);
  if (turnsLeft <= noteAt || finishTime) {
    const left =
      turnsLeft === 0
        ? 'this was the last turn of the run'
        : `${String(turnsLeft)} turn${turnsLeft === 1 ? '' : 's'} left in this run`;
    return `\n\n[loop: ${turnNo}, ${left}. Do what must still be done (write, post, answer, commit) before reading anything more.]`;
  }
  const halfTime = timeBudget !== undefined && elapsedMs >= timeBudget.timeoutMs / 2;
  if (
    halfTime ||
    (maxIterations >= HALFWAY_NOTE_MIN_ITERATIONS && iteration + 1 >= maxIterations / 2)
  ) {
    return `\n\n[loop: ${turnNo}. Half the run is spent: save what runs so far (commit, post) now, then keep improving.]`;
  }
  return `\n\n[loop: ${turnNo}.]`;
}

/**
 * Sent as a user message after the last working turn. Without it a run that used
 * every turn ended on a tool call with no answer and was marked failed: 3 of 5
 * fleet-verifier children on 2026-10-13 had already posted their verdicts. A note
 * inside a tool result did not stop the model calling tools; this message did.
 */
export const ANSWER_TURN_NOTE =
  '[loop: this run is out of turns and no more tool calls will run. Reply now with your final answer.]';

/** Middle-elide a tool result so one oversized payload cannot own the context. */
export function capToolResult(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.75);
  const tail = max - head;
  return `${text.slice(0, head)}\n… [tool result truncated: ${String(text.length - max)} of ${String(text.length)} chars elided] …\n${text.slice(text.length - tail)}`;
}

/**
 * Vendor-agnostic tool-use loop.
 */
export class AgentExecutor<TType extends string = string, TPhase extends string = string> {
  private readonly registry: AgentRegistry<TType, TPhase>;
  private readonly llm: LLMClient;
  private readonly toolProviders: ToolProviderRegistry;
  private readonly sinks: readonly TraceSink[];
  private readonly defaultMaxIterations: number;
  private readonly maxRetries: number;
  private readonly backoffSchedule: readonly number[];
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly toolGuards: typeof DEFAULT_TOOL_GUARDS;

  constructor(options: AgentExecutorOptions<TType, TPhase>) {
    if (!options.llm) {
      throw new NoLLMClientError();
    }
    if (
      options.defaultMaxIterations !== undefined &&
      (!Number.isInteger(options.defaultMaxIterations) || options.defaultMaxIterations <= 0)
    ) {
      throw new InvalidConfigError('defaultMaxIterations', 'must be a positive integer');
    }

    // Validate retry-policy fields up front so misconfiguration is a
    // construct-time programmer error, not a per-call surprise.
    const rp = options.retryPolicy;
    if (rp?.maxRetries !== undefined && (!Number.isInteger(rp.maxRetries) || rp.maxRetries < 0)) {
      throw new InvalidConfigError('retryPolicy.maxRetries', 'must be a non-negative integer');
    }
    if (rp?.backoffSchedule !== undefined) {
      if (!Array.isArray(rp.backoffSchedule)) {
        throw new InvalidConfigError(
          'retryPolicy.backoffSchedule',
          'must be an array of ms numbers',
        );
      }
      for (const v of rp.backoffSchedule) {
        if (!Number.isFinite(v) || v < 0) {
          throw new InvalidConfigError(
            'retryPolicy.backoffSchedule',
            'each entry must be a non-negative finite number',
          );
        }
      }
    }

    this.registry = options.registry;
    this.llm = options.llm;
    this.sinks = options.sinks ?? [];
    this.defaultMaxIterations = options.defaultMaxIterations ?? 30;
    this.maxRetries = rp?.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.backoffSchedule =
      rp?.backoffSchedule && rp.backoffSchedule.length > 0
        ? rp.backoffSchedule
        : DEFAULT_BACKOFF_SCHEDULE;
    this.sleep =
      rp?.sleep ?? ((ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms)));
    this.toolGuards = { ...DEFAULT_TOOL_GUARDS, ...(options.toolGuards ?? {}) };

    // Wrap providers into a federation registry; throws on tool-name conflict.
    const providers = options.toolProviders ?? [];
    this.toolProviders = new ToolProviderRegistry();
    for (const p of providers) {
      this.toolProviders.register(p);
    }
  }

  /**
   * Pick the backoff window before retry attempt `attemptIdx` (1-indexed: the
   * wait BEFORE retry #1 lives at `backoffSchedule[0]`, etc.).
   *
   * `Retry-After` from the upstream wins when present. The schedule clamps
   * to its last entry when callers ask for an attempt beyond the table —
   * defensive rather than throwing on a config mismatch.
   *
   * NH2 (audit-rev2 C2 §3) — `Retry-After` is also CAPPED at
   * `RETRY_AFTER_MAX_MS` (30s). A misbehaving or adversarial gateway that
   * returns `Retry-After: 600` (10 minutes) or `Retry-After: 3600` (1 hour)
   * must not be allowed to wedge the pod for the full duration. The cap
   * preserves the gateway's preferred pacing for normal values
   * (sub-30s) while bounding worst-case sleep latency. `Retry-After: 0`
   * remains honored verbatim per the existing immediate-retry contract.
   */
  private pickBackoffMs(attemptIdx: number, retryAfterSec: number | undefined): number {
    if (retryAfterSec !== undefined) {
      return Math.min(Math.max(0, Math.floor(retryAfterSec * 1000)), RETRY_AFTER_MAX_MS);
    }
    const i = Math.min(attemptIdx - 1, this.backoffSchedule.length - 1);
    return this.backoffSchedule[Math.max(0, i)] ?? 0;
  }

  /**
   * Sleep `ms` milliseconds, but resolve EARLY if `signal` aborts.
   *
   * NH2 (audit-rev2 C2 §3) — the prior implementation
   * (`await this.sleep(backoffMs)`) blocked for the full duration
   * regardless of abort. A SIGTERM landing mid-sleep had to wait for
   * the timer to fire before the post-sleep `signal.aborted` check
   * could surface the cancellation, and at gateway-supplied
   * `Retry-After` values approaching `terminationGracePeriodSeconds`
   * the kubelet would SIGKILL the pod before the abort path could
   * unwind to the run loop's `cancelled` downgrade.
   *
   * Implementation: race the configured sleep against an `'abort'`
   * event on `signal`. The injected `this.sleep` (defaulted to
   * setTimeout-Promise; tests inject a fake) still drives the timer
   * arm; the abort arm wins immediately when the signal fires
   * mid-sleep. Listener is cleaned up on either resolution path so a
   * still-pending sleep doesn't leak a listener after abort.
   *
   * Resolution semantics: this method always resolves (never rejects)
   * — the caller is responsible for the post-sleep abort check and
   * the typed throw. This mirrors the existing
   * `await this.sleep(ms); if (signal.aborted) throw err;` pattern.
   */
  private async sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
    // Always invoke the injected sleep so the configured/test-fake
    // implementation observes the call (the existing test pattern
    // records `sleep(ms)` invocations to assert backoff sequences,
    // including the `Retry-After: 0 → recordedSleeps: [0]` contract).
    // The race against `signal` runs in parallel; whichever resolves
    // first wins.
    if (signal.aborted) {
      // Pre-aborted: still call the injected sleep so tests record
      // the attempt, but do not wait for its completion. The caller's
      // post-sleep `signal.aborted` check surfaces the abort
      // immediately on the next tick.
      void this.sleep(ms);
      return;
    }
    await new Promise<void>((resolve) => {
      let settled = false;
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      // Drive the timer arm via the injected sleep so tests retain
      // the deterministic "fire backoffs without burning wall clock"
      // pattern. Errors from the injected fake (shouldn't happen in
      // practice) are swallowed — the post-sleep abort check is the
      // authoritative signal.
      void this.sleep(ms).then(() => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve();
      });
    });
  }

  /**
   * Wrap one `LLMClient.chat()` call with the 429/0-retry policy.
   *
   * Returns either a `ChatResult` (success on attempt 0..N) or rethrows
   * the final error (any non-429/non-0, OR the last 429/0 after exhausting
   * retries). Emits one `llm_call` trace per attempt with the executor's
   * shared `seq` counter — the caller (run loop) appends the success trace
   * separately when this resolves successfully, so `chatWithRetry` ONLY
   * traces the FAILED attempts. The successful attempt is recorded by the
   * existing call site to keep that trace's payload (output_content,
   * synthesized tool_calls, usage accounting) co-located with the place
   * that consumes it.
   *
   * Honors `signal` between attempts: when the signal aborts during
   * backoff, the next retry is skipped and the underlying abort error
   * propagates through the loop's existing `signal.aborted` catch.
   */
  private async chatWithRetry(
    chatRequest: ChatRequest,
    llmCtx: ClientContext,
    bookkeeping: {
      runId: string;
      model: string | undefined;
      currentMessages: readonly ChatMessage[];
      toolDescriptors: readonly ToolDescriptor[];
      seqRef: { value: number };
      traces: TraceEntry[];
      llmStart: number;
      /**
       * Piece 3 (CONTEXT-AWARENESS.md §4.5) — per-run handles for
       * the substrate-side context-window safety-net. The budget is
       * passed by reference so cumulative token state visible at the
       * pre-call check matches the run loop's accounting at the
       * moment of the check (mutated AFTER each successful chat());
       * the threshold is a per-run scalar resolved + validated up in
       * `run()`.
       */
      budget: RunBudget;
      contextSafetyThreshold: number;
      /** Post-compaction pressure; reported last-call usage stays in the budget. */
      compactedContextTokens?: number;
    },
  ): Promise<{
    result: ChatResult;
    attempts: number;
    lastBackoffMs: number | undefined;
    /**
     * L14 (audit-rev2 C2 §1) — wall-clock at the start of the
     * successful attempt's `llm.chat()` call (the value the run-loop
     * should use as the success-trace's `llmStart` baseline so
     * `latency_ms = Date.now() - successAttemptStart` reflects the
     * winning attempt's actual time-to-response, not "now minus a
     * small epsilon"). On attempt 0 success this equals the
     * `bookkeeping.llmStart` the caller passed in; after retries it
     * reflects the post-sleep timestamp of the FINAL attempt.
     */
    successAttemptStart: number;
  }> {
    let attemptIdx = 0;
    let lastBackoffMs: number | undefined;
    // L14 (audit-rev2 C2 §1) — capture each attempt's wall-clock
    // start so the success path returns the WINNING attempt's start
    // (used by the run-loop's success-trace `latency_ms` calc). The
    // first attempt inherits `bookkeeping.llmStart` from the caller;
    // each retry resets this to `Date.now()` AFTER the post-sleep
    // re-entry so the value matches the moment the next
    // `llm.chat()` call begins (not pre-sleep, not pre-pre-call
    // safety-net check).
    let attemptStart = bookkeeping.llmStart;
    // Loop runs at most maxRetries+1 times: original (attempt 0) + maxRetries.
    for (;;) {
      try {
        // ─── Piece 3 (CONTEXT-AWARENESS.md §4.5) ──────────────────
        // Substrate-side context-window safety-net. Refuse the next
        // LLM call when cumulative tokens reach the configured
        // fraction of the model's window — fail clean here instead
        // of letting the upstream's terminal `400
        // context_length_exceeded` land. Status 0 on a genuine transport
        // failure DOES reach the transient-retry gate at :640-643, which
        // retries on `status === 429` OR an unprefixed `status === 0`
        // transport failure; this refusal carries the
        // `CONTEXT_REFUSAL_PREFIX` body, which the gate's body check uses to
        // keep the refusal out of the retry path, so refusal is terminal.
        //
        // Gate on `contextWindowTokens !== undefined` so back-compat
        // configs (no chart entry, env unset) are no-ops. When both
        // values are set, every retry attempt re-checks — consistent
        // with the per-attempt 429 trace pattern even though refusal
        // is terminal in practice.
        const window = bookkeeping.budget.contextWindowTokens;
        if (window !== undefined) {
          // 2026-09-14: the last call's context, not the cumulative sum —
          // the sum refused every 20-iteration concierge task at
          // "cumulative=265k" while its conversation was ~40k tokens.
          const used = bookkeeping.compactedContextTokens ?? bookkeeping.budget.contextTokens ?? 0;
          const limit = bookkeeping.contextSafetyThreshold * window;
          if (used >= limit) {
            const reason = `${CONTEXT_REFUSAL_PREFIX}: context=${used} window=${window} threshold=${bookkeeping.contextSafetyThreshold} limit=${limit.toFixed(0)}`;
            // Use status=0 so the existing transient-retry gate (the
            // `isTransient` check gated to `status === 429` and
            // unprefixed `status === 0` in
            // `chatWithRetry`'s catch arm) does NOT
            // kick in: refusal is terminal. The reason string is
            // carried in `body` per the canonical
            // `LLMClientHttpError(status, body, ...)` arg order, and
            // ALSO replaces the auto-synthesized "LLM backend
            // returned HTTP 0" message so the substrate's status
            // writer (packages/agent-pod/src/status.ts) surfaces the
            // structured reason via `error.message` per
            // docs/CONTEXT-AWARENESS.md §4.5.
            const refusal = new LLMClientHttpError(0, reason);
            refusal.message = reason;
            throw refusal;
          }
        }
        const result = await this.llm.chat(chatRequest, llmCtx);
        return { result, attempts: attemptIdx, lastBackoffMs, successAttemptStart: attemptStart };
      } catch (err) {
        // Retry on LLMClientHttpError(status=429). Aborts, protocol
        // errors and other HTTP statuses propagate immediately.
        // Also retry transport failures (status 0 from a rejected fetch:
        // ECONNRESET, DNS, a socket closed mid-upload). Together with 429,
        // these are the two transient triggers the gate below implements. The
        // substrate's own context-window refusal shares status 0 but is
        // terminal — its body prefix keeps it out of the retry path.
        // 502/503/504 are the gateway saying its backend was not there for
        // this one call (a reload, a timeout, a busy GPU): the same bounded
        // ladder as a 429, never an open-ended one. A 500 is still terminal.
        const isTransient =
          err instanceof LLMClientHttpError &&
          (err.status === 429 ||
            err.status === 502 ||
            err.status === 503 ||
            err.status === 504 ||
            (err.status === 0 && !(err.body ?? '').startsWith(CONTEXT_REFUSAL_PREFIX)));
        const canRetry = isTransient && attemptIdx < this.maxRetries;
        if (!canRetry) {
          // If this WAS the final transient attempt, emit a per-attempt trace
          // so observers see the full ladder; the run loop's catch arm
          // emits its own llm_call entry for the final failure record
          // too — but that one is keyed on the LATEST attempt. Emit
          // here only for the EARLIER attempts that the run loop's
          // catch will not see (it sees only the last throw).
          throw err;
        }
        // Trace the failed attempt BEFORE sleeping so the trace order
        // (failed call → backoff → retry call) reflects wall time.
        const backoffMs = this.pickBackoffMs(attemptIdx + 1, err.retryAfterSec);
        const errMsg = err.message;
        const errEntry: TraceEntry = {
          schema_version: '1',
          run_id: bookkeeping.runId,
          sequence: bookkeeping.seqRef.value++,
          trace_type: 'llm_call',
          timestamp_ms: Date.now(),
          latency_ms: Date.now() - bookkeeping.llmStart,
          ...(bookkeeping.model !== undefined && { model: bookkeeping.model }),
          input_messages: captureDiagnostic(bookkeeping.currentMessages),
          tools_available: JSON.stringify(bookkeeping.toolDescriptors.map((t) => t.name)),
          cost_usd: null,
          error: captureDiagnostic(errMsg),
          retry_attempt: attemptIdx,
        };
        bookkeeping.traces.push(errEntry);
        await this.emitToSinks(errEntry);

        // Sleep before the retry. NH2 (audit-rev2 C2 §3) — sleep is
        // ABORT-INTERRUPTIBLE: a SIGTERM landing mid-backoff resolves
        // immediately via `sleepWithAbort`'s race against the abort
        // event. Without this, a `Retry-After: 30` sleep with SIGTERM
        // at second 5 would wait the full 30s before surfacing,
        // burning through the kubelet's
        // `terminationGracePeriodSeconds` and SIGKILL-ing before the
        // status patch could land. The 30s ceiling on
        // `pickBackoffMs` (RETRY_AFTER_MAX_MS) bounds the worst case
        // even in the no-abort scenario.
        await this.sleepWithAbort(backoffMs, llmCtx.abortSignal);
        if (llmCtx.abortSignal.aborted) {
          // Throw a typed abort error so the retry loop unwinds
          // cleanly. The run loop's outer catch (executor.ts run-loop
          // catch arm) checks `signal.aborted` and downgrades to
          // `status='cancelled'` regardless of the thrown class —
          // `LLMClientAbortError` makes the abort intent explicit in
          // the error chain (and in the failed-trace's `error`
          // field). The cause is the captured 429 so debug history
          // points to "gave up the retry due to abort," not "abort
          // happened spontaneously."
          const abortErr = new LLMClientAbortError();
          (abortErr as unknown as { cause?: unknown }).cause = err;
          throw abortErr;
        }

        lastBackoffMs = backoffMs;
        attemptIdx++;
        // Reset both the bookkeeping mirror (still the basis of the
        // FAILED-attempt trace's latency at line 578 — which now
        // measures only THIS attempt's pre-sleep failure window,
        // not cumulative backoff) AND the local `attemptStart`
        // tracker that drives the success-path `successAttemptStart`
        // return value (L14 / audit-rev2 C2 §1). The two stay
        // synchronized post-sleep so the failed-attempt trace's
        // latency baseline matches what the success path would
        // observe if THIS retry succeeds.
        const now = Date.now();
        bookkeeping.llmStart = now;
        attemptStart = now;
      }
    }
  }

  /**
   * Execute the tool-use loop for one run.
   *
   * Always resolves to `ExecutionResult` for expected failures (status carries
   * the kind). Throws only on programmer errors:
   *
   * - `AgentNotFoundError` — `input.agentType` not in the registry
   * - `InvalidConfigError` — `input.maxIterations` not a positive integer
   */
  async run(input: RunInput<TType>): Promise<ExecutionResult> {
    // ─── Setup ───────────────────────────────────────────────────────
    const agentDef = this.registry.getAgent(input.agentType);
    if (!agentDef) {
      throw new AgentNotFoundError(input.agentType);
    }
    if (
      input.maxIterations !== undefined &&
      (!Number.isInteger(input.maxIterations) || input.maxIterations <= 0)
    ) {
      throw new InvalidConfigError('maxIterations', 'must be a positive integer');
    }
    if (
      input.timeBudget !== undefined &&
      (!Number.isFinite(input.timeBudget.startedAtMs) ||
        !Number.isFinite(input.timeBudget.timeoutMs) ||
        input.timeBudget.timeoutMs <= 0)
    ) {
      throw new InvalidConfigError(
        'timeBudget',
        'requires a finite start and positive finite timeout',
      );
    }
    // Piece 3 (CONTEXT-AWARENESS.md §4.5) — validate the safety
    // threshold up front. MUST be in (0, 1]. The contract default
    // (0.95) is applied below when the field is omitted; explicit
    // out-of-range values fail-FAST so a misconfigured operator chart
    // doesn't silently degrade to "never refuse" or "always refuse".
    if (
      input.contextSafetyThreshold !== undefined &&
      (!Number.isFinite(input.contextSafetyThreshold) ||
        input.contextSafetyThreshold <= 0 ||
        input.contextSafetyThreshold > 1)
    ) {
      throw new InvalidConfigError(
        'contextSafetyThreshold',
        'must be a finite number in the range (0, 1]',
      );
    }

    const runId = input.runId ?? randomUUID();
    const signal = input.signal ?? new AbortController().signal;
    const maxIterations = input.maxIterations ?? this.defaultMaxIterations;
    // Piece 3 — resolve the per-run threshold (default 0.95 per
    // docs/CONTEXT-AWARENESS.md §4.1). The agent-pod's runner reads
    // KAGENT_CONTEXT_SAFETY_THRESHOLD from env and threads it here;
    // tests pass it directly. The check is gated on
    // `budget.contextWindowTokens !== undefined` regardless, so this
    // value is moot until the operator wires the window per modelClass.
    const contextSafetyThreshold = input.contextSafetyThreshold ?? 0.95;

    const budget: RunBudget = {
      cumulativeInputTokens: 0,
      cumulativeOutputTokens: 0,
      cumulativeCostUsd: null,
      ...(input.tokenLimit !== undefined && { tokenLimit: input.tokenLimit }),
      ...(input.costLimitUsd !== undefined && { costLimitUsd: input.costLimitUsd }),
      // v0.1.9 — mirror the model's context-window onto RunBudget so the
      // safety-net (Piece 3, pre-call check in chatWithRetry) and the
      // `context_pressure_ignored` detector (Piece 4) read one source.
      ...(input.contextWindowTokens !== undefined && {
        contextWindowTokens: input.contextWindowTokens,
      }),
    };
    // v0.1.9 / NB1 — hand the LIVE mutable budget reference back to the
    // caller so `tokenUtilizationSnapshot` (wired through
    // `defineGetMyContext` in main.ts) reads cumulative tokens at
    // TOOL-CALL time, not at construction. Wrapped in try/catch so a
    // misbehaving observer cannot fail the run (the budget itself is
    // owned by the executor; the callback is a one-way data export).
    if (input.onBudgetReady !== undefined) {
      try {
        input.onBudgetReady(budget);
      } catch (err) {
        // Defensive: log but do not propagate. The hook is observation
        // only; an exception here would otherwise terminate a run for
        // a wireup defect rather than for any agent-loop fault.
        console.warn(
          `[agent-loop] onBudgetReady observer threw — ignoring: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    const traces: TraceEntry[] = [];
    // Run-local operator-input queue: drained from `pollOperatorInput` at the
    // top of each iteration; at most OPERATOR_INPUT_PER_TURN enter the
    // conversation per turn, the rest carries to the next call.
    const operatorQueue: string[] = [];
    // Sequence counter as a mutable ref so `chatWithRetry` can advance it
    // when emitting per-attempt failure traces. The run loop reads the
    // same `seqRef.value` for its own trace appends below.
    const seqRef = { value: 0 };

    // Pre-loop abort check (RESEARCH §7 Pitfall 6) — return BEFORE any work.
    if (signal.aborted) {
      return {
        runId,
        status: 'cancelled',
        finalContent: null,
        hitIterationCap: false,
        budget,
        traces,
      };
    }

    // Build initial messages: prepend systemPrompt as `role: 'system'` if set
    // and not already supplied by the caller.
    const currentMessages: ChatMessage[] = [...input.messages];
    // Measured from the backend's usage on each call; drives compaction.
    let tokensPerChar = DEFAULT_TOKENS_PER_CHAR;
    let requestChars = 0;
    let lastInputTokens: number | undefined;
    let lastOutputTokens = 0;
    if (
      agentDef.systemPrompt &&
      (currentMessages.length === 0 || currentMessages[0]?.role !== 'system')
    ) {
      currentMessages.unshift({ role: 'system', content: agentDef.systemPrompt });
    }

    // Federate tool descriptors across all providers (D-11). Pass the
    // run's `runId` + `signal` (WS-G) so subprocess-backed providers
    // (e.g. MCP) can wire `tools/list` cancellation through to their
    // underlying RPC — without this, a slow MCP server's listTools()
    // pins the loop until the SDK default 60s timeout fires.
    const describeCtx: ToolInvocationContext = { runId, abortSignal: signal };
    const toolDescriptors: ToolDescriptor[] = await this.toolProviders.describeAll(describeCtx);
    // Sent with every call; compaction cannot remove it.
    const schemaChars = toolDescriptors.length > 0 ? JSON.stringify(toolDescriptors).length : 0;

    let finalContent: string | null = null;
    let status: TerminalStatus = 'completed';
    let errorBox: { message: string; cause?: unknown } | undefined;
    let completedNaturally = false;
    // Per-tool totals stay run-wide; exact-call counts reset on successful different calls.
    const callsPerTool = new Map<string, number>();
    const identicalCalls = new Map<string, number>();

    // ─── Main loop ───────────────────────────────────────────────────
    let selfChecked = false;
    let toolCallsInRun = 0;
    for (let iteration = 0; iteration <= maxIterations; iteration++) {
      // Invariant 2.a — abort check at top of iteration.
      if (signal.aborted) {
        status = 'cancelled';
        completedNaturally = true;
        break;
      }
      // Drain operator input once per turn: at most OPERATOR_INPUT_PER_TURN
      // messages enter the conversation now; the rest carries to the next
      // call. A rejected poll is logged and skipped; an absent source is a
      // no-op. Runs after the abort check and before the answer-turn note.
      if (input.pollOperatorInput !== undefined) {
        try {
          const drained = await input.pollOperatorInput();
          if (drained.length > 0) {
            operatorQueue.push(...drained);
          }
        } catch (err) {
          console.warn(
            `[agent-loop] run ${runId}: pollOperatorInput rejected — skipping: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        const take = operatorQueue.splice(0, OPERATOR_INPUT_PER_TURN);
        for (const text of take) {
          currentMessages.push({ role: 'user', content: `[operator message] ${text}` });
        }
      }
      const answerTurn = iteration === maxIterations;
      if (answerTurn) currentMessages.push({ role: 'user', content: ANSWER_TURN_NOTE });

      // Iteration-boundary trace (RESEARCH §8 Q2 — at start of iteration).
      const boundaryEntry: TraceEntry = {
        schema_version: '1',
        run_id: runId,
        sequence: seqRef.value++,
        trace_type: 'iteration_boundary',
        timestamp_ms: Date.now(),
        latency_ms: 0,
        iteration,
      };
      traces.push(boundaryEntry);
      await this.emitToSinks(boundaryEntry);

      // (0) Fit the conversation to the model's window before asking.
      let compactedContextTokens: number | undefined;
      if (budget.contextWindowTokens !== undefined) {
        const beforeChars = conversationChars(currentMessages);
        const reserveTokens = Math.max(lastOutputTokens, agentDef.llmParams?.maxTokens ?? 0);
        const observedPressureTokens = Math.max(lastInputTokens ?? 0, budget.contextTokens ?? 0);
        const compacted = compactConversation(
          currentMessages,
          budget.contextWindowTokens,
          tokensPerChar,
          observedPressureTokens > 0 ? observedPressureTokens : undefined,
          { schemaChars, reserveTokens },
        );
        if (compacted > 0) {
          const afterChars = conversationChars(currentMessages);
          if (afterChars < beforeChars) {
            // Compaction invalidates the previous call's pressure. Estimate
            // the request actually being sent, preserving the output reserve
            // and the tools that compaction cannot remove; the ratio is
            // measured over the same messages + schemas, so nothing is counted
            // twice. Keep reported usage intact for accounting.
            compactedContextTokens =
              Math.ceil((afterChars + schemaChars) * tokensPerChar) + reserveTokens;
          }
          console.warn(
            `[agent-loop] run ${runId}: compacted ${String(compacted)} earlier tool result(s) to fit the context window`,
          );
        }
      }

      // (1) Call LLM
      const llmCtx: ClientContext = { runId, abortSignal: signal };
      // systemPrompt already prepended into messages above — intentionally omitted here.
      const chatRequest: ChatRequest = {
        messages: currentMessages,
        ...(agentDef.defaultModel !== undefined && { model: agentDef.defaultModel }),
        ...(toolDescriptors.length > 0 && { tools: toolDescriptors }),
        ...(answerTurn && toolDescriptors.length > 0 && { toolChoice: 'none' as const }),
        ...(agentDef.llmParams?.temperature !== undefined && {
          temperature: agentDef.llmParams.temperature,
        }),
        ...(agentDef.llmParams?.maxTokens !== undefined && {
          maxTokens: agentDef.llmParams.maxTokens,
        }),
        ...(agentDef.llmParams?.stopSequences !== undefined && {
          stopSequences: agentDef.llmParams.stopSequences,
        }),
        ...(agentDef.llmParams?.extraBody !== undefined && {
          extraBody: agentDef.llmParams.extraBody,
        }),
      };
      requestChars = conversationChars(currentMessages) + schemaChars;
      let llmStart = Date.now();
      const llmStarted: TraceEntry = {
        schema_version: '1',
        run_id: runId,
        sequence: seqRef.value++,
        trace_type: 'operation_started',
        operation_kind: 'llm_call',
        operation_id: `llm:${iteration}`,
        timestamp_ms: llmStart,
        latency_ms: 0,
        ...(agentDef.defaultModel !== undefined && { model: agentDef.defaultModel }),
      };
      traces.push(llmStarted);
      await this.emitToSinks(llmStarted);
      let llmResult: ChatResult;
      let retryAttempts = 0;
      let lastBackoffMs: number | undefined;
      try {
        const outcome = await this.chatWithRetry(chatRequest, llmCtx, {
          runId,
          model: agentDef.defaultModel,
          currentMessages,
          toolDescriptors,
          seqRef,
          traces,
          llmStart,
          // Piece 3 — substrate-side context-window safety-net
          // threading. Pass the live budget by reference so the
          // pre-call check sees mutations from prior successful
          // chat() calls (token accounting block, `budget.cumulativeInputTokens +=` below).
          budget,
          contextSafetyThreshold,
          ...(compactedContextTokens !== undefined && { compactedContextTokens }),
        });
        llmResult = outcome.result;
        retryAttempts = outcome.attempts;
        lastBackoffMs = outcome.lastBackoffMs;
        // L14 (audit-rev2 C2 §1) — chatWithRetry now returns the
        // ACTUAL wall-clock start of the successful attempt, not a
        // best-effort approximation. The success-trace's
        // `latency_ms = Date.now() - llmStart` below now reflects
        // exactly the winning attempt's time-to-response (matching
        // the per-attempt failure traces' shape: they're all keyed
        // off their respective attempt-start timestamps). Previously
        // this was rewritten to `Date.now()` on retry so latency
        // collapsed to ~0 in the success-trace; that produced
        // misleading per-attempt latency in Langfuse for any retry
        // that succeeded.
        llmStart = outcome.successAttemptStart;
      } catch (err) {
        // Invariant 2.e — abort check inside LLM catch arm.
        if (signal.aborted) {
          status = 'cancelled';
          completedNaturally = true;
          break;
        }
        const msg = err instanceof Error ? err.message : String(err);
        const errEntry: TraceEntry = {
          schema_version: '1',
          run_id: runId,
          sequence: seqRef.value++,
          trace_type: 'llm_call',
          operation_id: `llm:${iteration}`,
          timestamp_ms: Date.now(),
          latency_ms: Date.now() - llmStart,
          ...(agentDef.defaultModel !== undefined && { model: agentDef.defaultModel }),
          input_messages: captureDiagnostic(currentMessages),
          tools_available: JSON.stringify(toolDescriptors.map((t) => t.name)),
          cost_usd: null,
          error: captureDiagnostic(msg),
          // When this throw is the FINAL 429 after retries were
          // exhausted, attribute the trace to the last attempt index
          // (maxRetries) so observers see the full ladder. For
          // non-429 throws, retryAttempts stays 0 — same field is
          // absent so the existing trace shape is unchanged.
          ...(err instanceof LLMClientHttpError &&
            err.status === 429 &&
            this.maxRetries > 0 && {
              retry_attempt: this.maxRetries,
            }),
        };
        traces.push(errEntry);
        await this.emitToSinks(errEntry);
        status = 'failed';
        errorBox = { message: msg, cause: err };
        completedNaturally = true;
        break;
      }

      // Synthesize stable tool-call IDs BEFORE recording the LLM trace
      // and BEFORE pushing the assistant message into chat history.
      // Some Llama 4 / Workers AI variants omit `id` entirely; if we
      // left those undefined on the assistant message and only
      // substituted a fallback when building the tool-result
      // `tool_call_id`, the model would re-read history with
      // mismatched (or absent) IDs and the multi-turn flow would
      // confuse it.
      //
      // Mutate a NEW array (do NOT mutate the LLMClient's response
      // object — callers may inspect or replay it). The synthesized
      // IDs are reused below for `tool_call_id` so assistant ↔ tool
      // message correlation always agrees, and the trace serializes
      // the synthesized version (not the under-specified original).
      const synthesizedToolCalls = llmResult.tool_calls
        ? llmResult.tool_calls.map((tc, idx) => ({
            ...tc,
            id: tc.id && tc.id.length > 0 ? tc.id : `call_${tc.name}_${seqRef.value + idx + 1}`,
          }))
        : undefined;

      // Audit-rev2 NM6 follow-up — provenance of token-count numbers.
      // When the gateway / backend reported usage, the executor records
      // the exact numbers; when it didn't, we fall back to the
      // `estimateTokens` heuristic (chars/4) which can drift 20-40%
      // from real tokenization. The trace marker lets operators
      // triaging a context-window incident see at a glance whether
      // cumulative budget readings are precise or approximated. See
      // docs/CONTEXT-AWARENESS.md §8.
      const usageReported =
        llmResult.usage?.inputTokens !== undefined && llmResult.usage.outputTokens !== undefined;
      const usageSource: 'reported' | 'estimate' = usageReported ? 'reported' : 'estimate';

      // (2) Record LLM trace + token + cost accounting
      const llmEntry: TraceEntry = {
        schema_version: '1',
        run_id: runId,
        sequence: seqRef.value++,
        trace_type: 'llm_call',
        operation_id: `llm:${iteration}`,
        timestamp_ms: Date.now(),
        latency_ms: Date.now() - llmStart,
        ...(agentDef.defaultModel !== undefined && { model: agentDef.defaultModel }),
        input_messages: captureDiagnostic(currentMessages),
        output_content: captureDiagnostic(llmResult.content),
        ...(llmResult.reasoning !== undefined && {
          output_reasoning: captureDiagnostic(llmResult.reasoning),
        }),
        ...(synthesizedToolCalls && {
          output_tool_calls: captureDiagnostic(synthesizedToolCalls),
        }),
        input_tokens_est:
          llmResult.usage?.inputTokens ??
          estimateTokens(currentMessages.map((m) => m.content).join('\n')),
        output_tokens_est: llmResult.usage?.outputTokens ?? estimateTokens(llmResult.content),
        usage_source: usageSource,
        cost_usd: llmResult.usage?.costUsd ?? null,
        ...(llmResult.stopReason !== undefined && { stop_reason: llmResult.stopReason }),
        tools_available: JSON.stringify(toolDescriptors.map((t) => t.name)),
        // When the chat() succeeded only after one or more retries,
        // stamp this trace with the attempt index that succeeded and
        // the backoff that preceded it. Common-path (no retry):
        // retryAttempts === 0, both fields stay omitted (existing
        // shape unchanged).
        ...(retryAttempts > 0 && { retry_attempt: retryAttempts }),
        ...(retryAttempts > 0 &&
          lastBackoffMs !== undefined && { retry_backoff_ms: lastBackoffMs }),
      };
      traces.push(llmEntry);
      await this.emitToSinks(llmEntry);

      // Token accounting — backend-reported wins; fallback to estimate.
      const callInputTokens =
        llmResult.usage?.inputTokens ??
        estimateTokens(currentMessages.map((m) => m.content).join('\n'));
      const callOutputTokens = llmResult.usage?.outputTokens ?? estimateTokens(llmResult.content);
      budget.cumulativeInputTokens += callInputTokens;
      budget.cumulativeOutputTokens += callOutputTokens;
      budget.contextTokens = callInputTokens + callOutputTokens;
      lastOutputTokens = callOutputTokens;
      if (llmResult.usage?.inputTokens !== undefined && requestChars > 0) {
        // Never below the chars/4 default: an under-count is what killed runs.
        tokensPerChar = Math.max(
          DEFAULT_TOKENS_PER_CHAR,
          llmResult.usage.inputTokens / requestChars,
        );
        lastInputTokens = llmResult.usage.inputTokens;
      }
      // Cost accounting — stays null until ANY backend reports cost.
      if (llmResult.usage?.costUsd != null) {
        budget.cumulativeCostUsd = (budget.cumulativeCostUsd ?? 0) + llmResult.usage.costUsd;
      }

      // (3) Budget cap check
      if (
        budget.tokenLimit !== undefined &&
        budget.cumulativeInputTokens + budget.cumulativeOutputTokens >= budget.tokenLimit
      ) {
        status = 'budget_exceeded';
        completedNaturally = true;
        break;
      }
      if (
        budget.costLimitUsd !== undefined &&
        budget.cumulativeCostUsd !== null &&
        budget.cumulativeCostUsd >= budget.costLimitUsd
      ) {
        status = 'budget_exceeded';
        completedNaturally = true;
        break;
      }

      // Invariant 2.b — abort check after LLM call.
      if (signal.aborted) {
        status = 'cancelled';
        completedNaturally = true;
        break;
      }

      // (4) Tool dispatch OR loop exit
      if (answerTurn || !synthesizedToolCalls || synthesizedToolCalls.length === 0) {
        // A tool call on the answer turn is never run; no text leaves the run capped.
        if (answerTurn && llmResult.content.trim().length === 0) break;
        if (!answerTurn && input.selfCheck !== undefined && !selfChecked && toolCallsInRun === 0) {
          selfChecked = true;
          currentMessages.push({
            role: 'assistant',
            content: llmResult.content,
            ...(llmResult.reasoning !== undefined && { reasoning: llmResult.reasoning }),
          });
          currentMessages.push({ role: 'user', content: input.selfCheck });
          continue;
        }
        finalContent = llmResult.content;
        completedNaturally = true;
        break;
      }
      toolCallsInRun += synthesizedToolCalls.length;

      // Append assistant message with the synthesized-id tool_calls.
      currentMessages.push({
        role: 'assistant',
        content: llmResult.content,
        ...(llmResult.reasoning !== undefined && { reasoning: llmResult.reasoning }),
        tool_calls: synthesizedToolCalls,
      });

      // Tool dispatch loop (one iteration per tool_call).
      let cancelledMidTool = false;
      for (const rawToolCall of synthesizedToolCalls) {
        // Invariant 2.d — abort check between tool calls.
        if (signal.aborted) {
          status = 'cancelled';
          cancelledMidTool = true;
          break;
        }

        // A name that unambiguously denotes one registered tool is that tool:
        // local models drop the namespace ("code_interpreter" for
        // code_interpreter.execute_code, 2026-09-09). The tool message keeps
        // the name the model used so its transcript stays consistent.
        const resolvedName = this.toolProviders.resolveName(rawToolCall.name);
        const toolCall =
          resolvedName !== undefined && resolvedName !== rawToolCall.name
            ? { ...rawToolCall, name: resolvedName }
            : rawToolCall;

        // Synthesis already happened above; reuse the (now non-empty) id.
        const callId = toolCall.id;

        // Tool guards: refuse the call (as a tool error the model reads)
        // instead of letting a loop spend the whole iteration budget.
        const perTool = (callsPerTool.get(toolCall.name) ?? 0) + 1;
        callsPerTool.set(toolCall.name, perTool);
        const signature = `${toolCall.name}:${JSON.stringify(toolCall.args ?? {})}`;
        const identical = (identicalCalls.get(signature) ?? 0) + 1;
        identicalCalls.set(signature, identical);
        const malformed = malformedToolArgs(toolCall.args);
        // A model asked to repeat a compacted call copies its stub (2026-10-13: two
        // forum posts went out with no body and came back only "say something").
        const placeholder =
          typeof toolCall.args === 'object' &&
          toolCall.args !== null &&
          COMPACTED_ARGS_KEY in toolCall.args;
        const guardMsg =
          malformed !== undefined
            ? `guard: the arguments of "${toolCall.name}" were not valid JSON (they began: ${JSON.stringify(malformed.slice(0, 160))}). The call was not run. Send it again with valid JSON arguments.`
            : placeholder
              ? `guard: the arguments of "${toolCall.name}" are the "${COMPACTED_ARGS_KEY}" placeholder that stands in this conversation for an earlier call's elided arguments, not arguments. The call was not run. Write every argument out in full.`
              : identical > this.toolGuards.maxIdenticalCalls
                ? `guard: "${toolCall.name}" was already called ${String(identical - 1)} times with these exact arguments without an intervening successful different call. Do not call it again; answer with what you have, or say what is missing.`
                : this.toolGuards.maxCallsPerTool !== undefined &&
                    perTool > this.toolGuards.maxCallsPerTool
                  ? `guard: "${toolCall.name}" has been called ${String(perTool - 1)} times in this run. Answer with what you have, or say what is missing.`
                  : undefined;
        // Sample after execution/trace emission, when the model-visible result
        // is appended. Slow tools and earlier tools in a batch consume time too.
        const turnsNote = (): string =>
          loopTurnNote(
            iteration,
            maxIterations,
            input.timeBudget === undefined
              ? undefined
              : {
                  elapsedMs: Date.now() - input.timeBudget.startedAtMs,
                  timeoutMs: input.timeBudget.timeoutMs,
                },
          );
        if (guardMsg !== undefined) {
          const guardEntry: TraceEntry = {
            schema_version: '1',
            run_id: runId,
            sequence: seqRef.value++,
            trace_type: 'tool_call',
            operation_id: callId,
            timestamp_ms: Date.now(),
            latency_ms: 0,
            tool_name: toolCall.name,
            tool_input: captureDiagnostic(toolCall.args),
            tool_output: captureDiagnostic(guardMsg),
            is_error: true,
            error: captureDiagnostic(guardMsg),
          };
          traces.push(guardEntry);
          await this.emitToSinks(guardEntry);
          currentMessages.push({
            role: 'tool',
            content: guardMsg + turnsNote(),
            tool_call_id: callId,
            name: rawToolCall.name,
          });
          continue;
        }

        const provider = this.toolProviders.providerFor(toolCall.name);

        if (!provider) {
          // Surface as tool error message (NOT executor throw).
          const near = this.toolProviders.candidatesFor(toolCall.name);
          const errMsg =
            `Tool "${toolCall.name}" has no registered provider` +
            (near.length > 0 ? `; did you mean ${near.join(' or ')}?` : '');
          const noProvEntry: TraceEntry = {
            schema_version: '1',
            run_id: runId,
            sequence: seqRef.value++,
            trace_type: 'tool_call',
            operation_id: callId,
            timestamp_ms: Date.now(),
            latency_ms: 0,
            tool_name: toolCall.name,
            tool_input: captureDiagnostic(toolCall.args),
            tool_output: captureDiagnostic(errMsg),
            is_error: true,
            error: captureDiagnostic(errMsg),
          };
          traces.push(noProvEntry);
          await this.emitToSinks(noProvEntry);
          currentMessages.push({
            role: 'tool',
            content: errMsg + (input.timeBudget === undefined ? '' : turnsNote()),
            tool_call_id: callId,
            name: rawToolCall.name,
          });
          continue;
        }

        const toolStart = Date.now();
        const toolStarted: TraceEntry = {
          schema_version: '1',
          run_id: runId,
          sequence: seqRef.value++,
          trace_type: 'operation_started',
          operation_kind: 'tool_call',
          operation_id: callId,
          timestamp_ms: toolStart,
          latency_ms: 0,
          tool_name: toolCall.name,
          tool_provider_id: provider.id,
          tool_input: captureDiagnostic(toolCall.args),
          tool_schema: captureSchemaDiagnostic(
            toolDescriptors.find((t) => t.name === toolCall.name)?.inputSchema,
          ),
        };
        traces.push(toolStarted);
        await this.emitToSinks(toolStarted);
        const toolCtx: ToolInvocationContext = { runId, abortSignal: signal };
        try {
          const toolResult: ToolResult = await provider.executeTool(toolCall, toolCtx);
          if (!toolResult.isError) {
            // A successful different call can change state (navigate, then
            // read the same session). Its success invalidates older repeat
            // counts. Keep this signature's count so immediate repetitions
            // still stop; failures and refused calls do not signal progress.
            identicalCalls.clear();
            identicalCalls.set(signature, identical);
          }
          const toolEntry: TraceEntry = {
            schema_version: '1',
            run_id: runId,
            sequence: seqRef.value++,
            trace_type: 'tool_call',
            operation_id: callId,
            timestamp_ms: Date.now(),
            latency_ms: Date.now() - toolStart,
            tool_name: toolCall.name,
            tool_provider_id: provider.id,
            tool_input: captureDiagnostic(toolCall.args),
            tool_output: captureDiagnostic(stringifyToolContent(toolResult.content)),
            is_error: toolResult.isError,
          };
          traces.push(toolEntry);
          await this.emitToSinks(toolEntry);
          currentMessages.push({
            role: 'tool',
            content:
              capToolResult(
                stringifyToolContent(toolResult.content),
                this.toolGuards.maxToolResultChars,
              ) + turnsNote(),
            tool_call_id: callId,
            name: rawToolCall.name,
          });
        } catch (err) {
          // Invariant 2.e — abort check inside tool catch arm.
          if (signal.aborted) {
            status = 'cancelled';
            cancelledMidTool = true;
            break;
          }
          const msg = err instanceof Error ? err.message : String(err);
          const errEntry: TraceEntry = {
            schema_version: '1',
            run_id: runId,
            sequence: seqRef.value++,
            trace_type: 'tool_call',
            operation_id: callId,
            timestamp_ms: Date.now(),
            latency_ms: Date.now() - toolStart,
            tool_name: toolCall.name,
            tool_provider_id: provider.id,
            tool_input: captureDiagnostic(toolCall.args),
            tool_output: captureDiagnostic(`Error: ${msg}`),
            is_error: true,
            error: captureDiagnostic(msg),
          };
          traces.push(errEntry);
          await this.emitToSinks(errEntry);
          currentMessages.push({
            role: 'tool',
            content: `Error: ${msg}${turnsNote()}`,
            tool_call_id: callId,
            name: rawToolCall.name,
          });
        }
      }

      if (cancelledMidTool) {
        completedNaturally = true;
        break;
      }
    }

    // Iteration-cap detection (RESEARCH §7 Pitfall 7).
    const hitIterationCap = !completedNaturally && status === 'completed';

    // Emit a `run_complete` finalization entry so sinks that model a
    // per-run lifecycle (OtelTraceSink → Langfuse trace; future
    // batched sinks) can stamp final-state attributes onto their
    // root-of-run representation BEFORE flush ends the underlying
    // span / connection. Sinks that don't care no-op naturally on the
    // unfamiliar trace_type. Stays in `traces[]` so consumers
    // inspecting the in-memory transcript see the same finalization
    // record as the on-wire sinks.
    const runCompleteEntry: TraceEntry = {
      schema_version: '1',
      run_id: runId,
      sequence: seqRef.value++,
      trace_type: 'run_complete',
      timestamp_ms: Date.now(),
      latency_ms: 0,
      final_content: finalContent !== null ? captureDiagnostic(finalContent) : null,
      final_status: status,
      cumulative_input_tokens: budget.cumulativeInputTokens,
      cumulative_output_tokens: budget.cumulativeOutputTokens,
      cumulative_cost_usd: budget.cumulativeCostUsd,
      hit_iteration_cap: hitIterationCap,
    };
    traces.push(runCompleteEntry);
    await this.emitToSinks(runCompleteEntry);

    // Flush sinks that opted in (D-19) — swallow errors.
    for (const sink of this.sinks) {
      if (sink.flush) {
        await sink.flush().catch(() => undefined);
      }
    }

    return {
      runId,
      status,
      finalContent,
      hitIterationCap,
      budget,
      traces,
      ...(errorBox !== undefined && { error: errorBox }),
    };
  }

  /** Fan out one trace entry to every registered sink; swallow per-sink errors per D-19. */
  private async emitToSinks(entry: TraceEntry): Promise<void> {
    if (this.sinks.length === 0) return;
    await Promise.all(
      this.sinks.map((s) =>
        Promise.resolve()
          .then(() => s.emit(entry))
          .catch(() => undefined),
      ),
    );
  }
}

/**
 * Reduce `ToolResult.content` (string OR ContentBlock[]) to a flat string for
 * inclusion in chat history. Structured blocks JSON-stringify; strings pass through.
 */
function stringifyToolContent(content: ToolResult['content']): string {
  if (typeof content === 'string') return content;
  return JSON.stringify(content);
}
