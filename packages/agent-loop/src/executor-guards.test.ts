/**
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Chris Knuteson
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { AgentRegistry } from './registry.js';
import {
  AgentExecutor,
  capToolResult,
  compactConversation,
  conversationChars,
  FIT_TO,
  KEEP_RECENT_TOOL_RESULTS,
  loopTurnNote,
} from './executor.js';
import { MALFORMED_TOOL_ARGS } from './llm-client.js';
import type { ChatMessage, ChatResult, ToolCall } from './llm-client.js';
import type { MyType, MyPhase } from './__fixtures__/agents.js';
import { chatAgent } from './__fixtures__/agents.js';
import { makeStubLLM } from './__fixtures__/stub-llm.js';
import { makeStubToolProvider } from './__fixtures__/stub-tool-provider.js';
import type { ToolProvider, ToolResult } from './tool-provider.js';

function echoProvider(reply: string): ToolProvider & { calls: number } {
  const p = {
    id: 'echo',
    calls: 0,
    describeTools: () =>
      Promise.resolve([
        { name: 'echo', description: 'echo', inputSchema: { type: 'object', properties: {} } },
      ]),
    executeTool: (): Promise<ToolResult> => {
      p.calls += 1;
      return Promise.resolve({ content: reply, isError: false });
    },
  };
  return p;
}

const call = (id: string, q: string) => ({
  content: '',
  tool_calls: [{ id, name: 'echo', args: { q } }],
});

describe('compactConversation', () => {
  const big = 'x'.repeat(4000); // ~1000 tokens each
  const conversation = (n: number): ChatMessage[] => {
    const msgs: ChatMessage[] = [
      { role: 'system', content: 'be useful' },
      { role: 'user', content: 'build it' },
    ];
    for (let i = 0; i < n; i += 1) {
      msgs.push({
        role: 'assistant',
        content: '',
        tool_calls: [{ id: `c${String(i)}`, name: 'echo', args: {} }],
      });
      msgs.push({ role: 'tool', content: big, tool_call_id: `c${String(i)}`, name: 'echo' });
    }
    return msgs;
  };

  it('does nothing while the prompt fits', () => {
    const msgs = conversation(3);
    expect(compactConversation(msgs, 100_000)).toBe(0);
    expect(msgs.every((m) => !m.content.startsWith('[compacted'))).toBe(true);
  });

  it('stubs newest-eligible bulky tool results first to preserve the early KV prefix and newest exchanges', () => {
    const msgs = conversation(20); // ~20k tokens of tool results
    const compacted = compactConversation(msgs, 20_000); // 78% = 15.6k -> compact to 50% = 10k
    expect(compacted).toBeGreaterThan(0);
    const tools = msgs.filter((m) => m.role === 'tool');
    const stubbed = tools.filter((m) => m.content.startsWith('[compacted'));
    expect(stubbed.length).toBe(compacted);
    const eligibleCount = tools.length - KEEP_RECENT_TOOL_RESULTS;
    // Earliest prefix before the compacted middle stays intact for KV prefix cache reuse
    expect(tools.slice(0, eligibleCount - compacted).every((m) => m.content === big)).toBe(true);
    expect(
      tools
        .slice(eligibleCount - compacted, eligibleCount)
        .every((m) => m.content.startsWith('[compacted')),
    ).toBe(true);
    expect(tools.slice(-KEEP_RECENT_TOOL_RESULTS).every((m) => m.content === big)).toBe(true);
    expect(stubbed[0]?.content).toContain('of echo (4000 chars)');
    expect(msgs[0]?.content).toBe('be useful');
    expect(
      msgs.filter((m) => m.role === 'assistant').every((m) => m.tool_calls !== undefined),
    ).toBe(true);
    expect(compactConversation(msgs, 20_000)).toBe(0);
  });

  it('stubs bulky eligible results while keeping a short early reading intact', () => {
    const msgs = conversation(24);
    const reading = JSON.stringify({ active: 153, measured_success: 8, cited: 217 }).padEnd(291);
    msgs[3] = { ...msgs[3]!, content: reading }; // the first result, the oldest
    const lastEligibleToolIdx = 2 + (24 - KEEP_RECENT_TOOL_RESULTS) * 2 - 1;
    expect(compactConversation(msgs, 24_000)).toBeGreaterThan(0);
    expect(msgs[3]?.content).toBe(reading);
    expect(msgs[lastEligibleToolIdx]?.content).toContain(
      '[compacted: an earlier tool result of echo (4000 chars)',
    );
  });

  it('preserves early KV prefix byte-for-byte when compacting a long conversation', () => {
    const msgs = conversation(30); // ~30k tokens of tool results; 18 eligible, 12 protected
    const before = structuredClone(msgs);
    const compacted = compactConversation(msgs, 32_000); // 78% = 24.96k -> 50% = 16k
    expect(compacted).toBeGreaterThan(0);
    expect(compacted).toBeLessThan(30 - KEEP_RECENT_TOOL_RESULTS);
    // Find first mutated index: everything before it stays 100% byte-identical for KV cache reuse
    const firstMutated = msgs.findIndex(
      (m, idx) => JSON.stringify(m) !== JSON.stringify(before[idx]),
    );
    expect(firstMutated).toBeGreaterThan(4);
    expect(msgs.slice(0, firstMutated)).toEqual(before.slice(0, firstMutated));
  });

  it('keeps the newest results over the target while the request fits under the refusal line', () => {
    const msgs = conversation(4); // ~4k tokens: past 60% of 6k, under 85%
    expect(compactConversation(msgs, 6_000)).toBe(0);
  });

  it('past the refusal line, elides older assistant text and protected results too', () => {
    // An inventor-shaped run: reasoning text every turn, all six results protected.
    const msgs = conversation(6).map((m) =>
      m.role === 'assistant' ? { ...m, content: 'r'.repeat(2000) } : m,
    );
    const original = structuredClone(msgs);
    const fits = (window: number, reserve: number) =>
      Math.ceil(conversationChars(msgs) * 0.25) + reserve <= FIT_TO * window;
    // ~9k tokens on a 12k window: it fits, and the reserve is what tips it over.
    expect(compactConversation(msgs, 12_000)).toBe(0);
    const compacted = compactConversation(msgs, 12_000, 0.25, undefined, { reserveTokens: 2_000 });
    expect(compacted).toBeGreaterThan(0);
    expect(fits(12_000, 2_000)).toBe(true);
    expect(msgs[2]?.content).toContain('[compacted: earlier assistant text (2000 chars)');
    expect(msgs[3]?.content).toContain('[compacted: an earlier tool result');
    // System, task and the latest exchange are never touched.
    expect(msgs.slice(0, 2)).toEqual(original.slice(0, 2));
    expect(msgs.slice(-2)).toEqual(original.slice(-2));
  });

  it('leaves results shorter than their stub alone', () => {
    const msgs = conversation(20).map((m) => (m.role === 'tool' ? { ...m, content: 'ok' } : m));
    const before = conversationChars(msgs);
    // The backend says the prompt is over 60%, but no stub would be smaller.
    expect(compactConversation(msgs, 1_000, 0.25, 900)).toBe(0);
    expect(conversationChars(msgs)).toBe(before);
  });

  it('keeps a 300-turn run under the refusal line, each call still with its results', () => {
    // The shape stubs alone cannot bound: short text and arguments (never stubbed)
    // and 3k-char results, under a 16k output reserve and 40k chars of schemas.
    const window = 65_536;
    const overhead = { schemaChars: 40_000, reserveTokens: 16_000 };
    const msgs: ChatMessage[] = [
      { role: 'system', content: 's'.repeat(20_000) },
      { role: 'user', content: 'invent something' },
    ];
    for (let turn = 0; turn < 300; turn += 1) {
      const id = `c${String(turn)}`;
      msgs.push({
        role: 'assistant',
        content: 't'.repeat(150),
        tool_calls: [{ id, name: 'code', args: { q: 'a'.repeat(150) } }],
      });
      msgs.push({ role: 'tool', content: 'r'.repeat(3_000), tool_call_id: id, name: 'code' });
      compactConversation(msgs, window, 0.3, undefined, overhead);
      const used =
        Math.ceil((conversationChars(msgs) + overhead.schemaChars) * 0.3) + overhead.reserveTokens;
      expect(used).toBeLessThan(0.95 * window);
      // Old stubbed exchanges are dropped before the newest results are touched.
      const recent = msgs.filter((m) => m.role === 'tool').slice(-KEEP_RECENT_TOOL_RESULTS);
      expect(recent.every((m) => m.content.length === 3_000)).toBe(true);
    }
    expect(msgs.slice(0, 2).map((m) => m.content.length)).toEqual([20_000, 16]);
    expect(msgs.at(-1)?.content).toBe('r'.repeat(3_000));
    let calls = new Set<string>();
    for (const m of msgs) {
      if (m.role === 'assistant') calls = new Set((m.tool_calls ?? []).map((tc) => tc.id));
      if (m.role === 'tool') expect(calls.has(m.tool_call_id ?? '')).toBe(true);
    }
  });

  it('drops nothing before the last user message, so two user turns never meet', () => {
    const turn = (id: string): ChatMessage[] => [
      {
        role: 'assistant',
        content: 't'.repeat(2_000),
        tool_calls: [{ id, name: 'echo', args: {} }],
      },
      { role: 'tool', content: big, tool_call_id: id, name: 'echo' },
    ];
    const msgs: ChatMessage[] = [
      { role: 'system', content: 'be useful' },
      { role: 'user', content: 'build it' },
      ...['a0', 'a1', 'a2', 'a3'].flatMap(turn),
      { role: 'user', content: 'check your work' },
      ...['b0', 'b1', 'b2', 'b3', 'b4', 'b5', 'b6', 'b7'].flatMap(turn),
    ];
    // ~18k tokens on a 12k window: stubs alone cannot fit it, so exchanges are dropped.
    expect(
      compactConversation(msgs, 12_000, 0.25, undefined, { reserveTokens: 2_000 }),
    ).toBeGreaterThan(0);
    const second = msgs.findIndex((m) => m.content === 'check your work');
    expect(msgs.slice(2, second).map((m) => m.tool_call_id ?? m.tool_calls?.[0]?.id)).toEqual([
      'a0',
      'a0',
      'a1',
      'a1',
      'a2',
      'a2',
      'a3',
      'a3',
    ]);
    expect(msgs[second + 1]?.role).toBe('assistant');
    expect(msgs.at(-1)?.tool_call_id).toBe('b7');
  });

  it('counts the tool schemas every request carries', () => {
    const msgs = conversation(6); // ~6k tokens: fits a 12k window alone
    expect(compactConversation(structuredClone(msgs), 12_000)).toBe(0);
    // 44k chars with the schemas: three protected results go to get under 75%.
    expect(compactConversation(msgs, 12_000, 0.25, undefined, { schemaChars: 20_000 })).toBe(3);
  });

  it('uses the measured tokens-per-char: denser text compacts sooner than chars/4 would', () => {
    // 20 results x 4000 chars = 80k chars: 20k tokens at 0.25, 32k at 0.4.
    // Window 40k: 60% = 24k. Under chars/4 nothing happens; measured, it compacts.
    expect(compactConversation(conversation(20), 40_000)).toBe(0);
    const msgs = conversation(20);
    expect(compactConversation(msgs, 40_000, 0.4)).toBeGreaterThan(0);
  });

  it("counts and stubs the assistant's own earlier tool-call arguments", () => {
    const code = 'print("x")\n'.repeat(400); // ~4.4k chars of arguments per call
    const msgs: ChatMessage[] = [{ role: 'system', content: 'be useful' }];
    for (let i = 0; i < 20; i += 1) {
      msgs.push({
        role: 'assistant',
        content: '',
        tool_calls: [{ id: `c${String(i)}`, name: 'code', args: { code } }],
      });
      msgs.push({ role: 'tool', content: 'ok', tool_call_id: `c${String(i)}`, name: 'code' });
    }
    // ~88k chars of arguments and almost no tool-result text: the old estimate saw nothing.
    const compacted = compactConversation(msgs, 28_000);
    expect(compacted).toBeGreaterThan(0);
    const calls = msgs.filter((m) => m.role === 'assistant');
    const newestEligible = calls[calls.length - KEEP_RECENT_TOOL_RESULTS - 1]?.tool_calls?.[0]
      ?.args as Record<string, unknown>;
    expect(newestEligible.__compacted).toContain('chars of arguments elided');
    // the newest calls keep their arguments
    const last = calls.at(-1)?.tool_calls?.[0]?.args as Record<string, unknown>;
    expect(last.code).toBe(code);
  });

  it("removes enough for the backend's real count even when the estimate is low", () => {
    const msgs = conversation(20); // estimate ~20k tokens at 0.25
    // The backend says the last prompt was 85k tokens on a 100k window (over 78%);
    // the estimate alone would do nothing.
    expect(compactConversation(conversation(20), 100_000)).toBe(0);
    const compacted = compactConversation(msgs, 100_000, 0.25, 85_000);
    // must remove (85k - 62k) / 0.25 = 92k chars: everything eligible goes
    expect(compacted).toBe(20 - KEEP_RECENT_TOOL_RESULTS);
  });
});

describe('capToolResult', () => {
  it('leaves short text alone and middle-elides long text keeping head and tail', () => {
    expect(capToolResult('abc', 10)).toBe('abc');
    const long = 'H'.repeat(900) + 'T'.repeat(300);
    const capped = capToolResult(long, 400);
    expect(capped.startsWith('H'.repeat(300))).toBe(true);
    expect(capped.endsWith('T'.repeat(100))).toBe(true);
    expect(capped).toContain('[tool result truncated: 800 of 1200 chars elided]');
  });
});

describe('AgentExecutor — tool guards', () => {
  let registry: AgentRegistry<MyType, MyPhase>;
  beforeEach(() => {
    registry = new AgentRegistry<MyType, MyPhase>();
    registry.register(chatAgent);
  });

  it('refuses the fifth identical call and the model answers with what it has', async () => {
    const provider = echoProvider('nothing here');
    const llm = makeStubLLM({
      scriptedChat: [
        call('c1', 'same'),
        call('c2', 'same'),
        call('c3', 'same'),
        call('c4', 'same'),
        call('c5', 'same'),
        { content: 'ok, giving up' },
      ],
    });
    const exec = new AgentExecutor({ registry, llm, toolProviders: [provider] });
    const result = await exec.run({
      agentType: 'chat',
      messages: [{ role: 'user', content: 'hi' }],
      maxIterations: 8,
    });
    expect(result.status).toBe('completed');
    expect(provider.calls).toBe(4);
    const guarded = result.traces.filter(
      (t) => t.trace_type === 'tool_call' && String(t.error ?? '').startsWith('guard:'),
    );
    expect(guarded).toHaveLength(1);
    expect(guarded[0]?.error).toContain('already called 4 times with these exact arguments');
  });

  it.each([false, true])(
    'allows extracting each newly navigated page (batched calls: %s)',
    async (batched) => {
      const sessionId = 'session-1';
      const urls = [
        'https://example.test/one',
        'https://example.test/two',
        'https://example.test/three',
      ];
      const extracted: string[] = [];
      let currentUrl = '';
      const provider = makeStubToolProvider({
        tools: [
          { name: 'browser.goto', description: 'Navigate the session', inputSchema: {} },
          { name: 'browser.extract_text', description: 'Read the current page', inputSchema: {} },
        ],
        onCall: (toolCall) => {
          if (toolCall.name === 'browser.goto') {
            currentUrl = (toolCall.args as { url: string }).url;
            return { content: currentUrl, isError: false };
          }
          extracted.push(currentUrl);
          return { content: `Content of ${currentUrl}`, isError: false };
        },
      });
      const responses: ChatResult[] = [];
      for (const [i, url] of urls.entries()) {
        const navigate: ToolCall = {
          id: `navigate-${i}`,
          name: 'browser.goto',
          args: { sessionId, url },
        };
        const extract: ToolCall = {
          id: `extract-${i}`,
          name: 'browser.extract_text',
          args: { sessionId },
        };
        if (batched) responses.push({ content: '', tool_calls: [navigate, extract] });
        else
          responses.push(
            { content: '', tool_calls: [navigate] },
            { content: '', tool_calls: [extract] },
          );
      }
      responses.push({ content: 'read all three pages' });
      const exec = new AgentExecutor({
        registry,
        llm: makeStubLLM({ scriptedResponses: responses }),
        toolProviders: [provider],
      });
      const result = await exec.run({
        agentType: 'chat',
        messages: [{ role: 'user', content: 'read three pages' }],
        maxIterations: 12,
      });

      expect(extracted).toEqual(urls);
      expect(result.status).toBe('completed');
      expect(result.traces.filter((t) => String(t.error ?? '').startsWith('guard:'))).toHaveLength(
        0,
      );
    },
  );

  it('allows an old signature after a successful call with different arguments', async () => {
    const provider = echoProvider('ok');
    const exec = new AgentExecutor({
      registry,
      llm: makeStubLLM({
        scriptedResponses: [
          call('a1', 'a'),
          call('a2', 'a'),
          call('b', 'b'),
          call('a3', 'a'),
          { content: 'done' },
        ],
      }),
      toolProviders: [provider],
    });
    const result = await exec.run({
      agentType: 'chat',
      messages: [{ role: 'user', content: 'go' }],
    });
    expect(provider.calls).toBe(4);
    expect(result.traces.filter((t) => String(t.error ?? '').startsWith('guard:'))).toHaveLength(0);
  });

  it.each(['isError', 'throws', 'missing-provider', 'malformed'])(
    'keeps repeat protection when an intervening different call makes no progress (%s)',
    async (failure) => {
      const provider = echoProvider('ok');
      const other = makeStubToolProvider({
        tools:
          failure === 'missing-provider'
            ? []
            : [{ name: 'other', description: '', inputSchema: {} }],
        onCall: () => {
          if (failure === 'throws') throw new Error('no progress');
          return { content: 'no progress', isError: true };
        },
      });
      const otherArgs = failure === 'malformed' ? { [MALFORMED_TOOL_ARGS]: '{' } : {};
      const exec = new AgentExecutor({
        registry,
        llm: makeStubLLM({
          scriptedResponses: [
            call('a1', 'a'),
            call('a2', 'a'),
            call('a3', 'a'),
            call('a4', 'a'),
            { content: '', tool_calls: [{ id: 'b', name: 'other', args: otherArgs }] },
            call('a5', 'a'),
            { content: 'done' },
          ],
        }),
        toolProviders: [provider, other],
      });
      const result = await exec.run({
        agentType: 'chat',
        messages: [{ role: 'user', content: 'go' }],
      });
      expect(provider.calls).toBe(4);
      const last = result.traces.filter((t) => t.trace_type === 'tool_call').at(-1);
      expect(last?.error).toContain('already called 4 times with these exact arguments');
    },
  );

  it('refuses a tool past maxCallsPerTool even with varying arguments', async () => {
    const provider = echoProvider('meh');
    const llm = makeStubLLM({
      scriptedChat: [
        call('c1', 'a'),
        call('c2', 'b'),
        call('c3', 'c'),
        call('c4', 'd'),
        { content: 'done' },
      ],
    });
    const exec = new AgentExecutor({
      registry,
      llm,
      toolProviders: [provider],
      toolGuards: { maxCallsPerTool: 3 },
    });
    const result = await exec.run({
      agentType: 'chat',
      messages: [{ role: 'user', content: 'hi' }],
      maxIterations: 8,
    });
    expect(result.status).toBe('completed');
    expect(provider.calls).toBe(3);
    const last = result.traces.filter((t) => t.trace_type === 'tool_call').at(-1);
    expect(last?.error).toContain('has been called 3 times in this run');
  });

  it('has no per-tool cap unless one is set: a single-tool agent may use every turn it has', async () => {
    // 2026-09-19/20: the fleet-auditor does every read and every write through one tool and
    // was refused its 9th call under the old constant 8, twice, with its audit unposted.
    const provider = echoProvider('ok');
    const llm = makeStubLLM({
      scriptedChat: [
        ...Array.from({ length: 12 }, (_, i) => call(`c${String(i)}`, `q${String(i)}`)),
        { content: 'posted' },
      ],
    });
    const exec = new AgentExecutor({ registry, llm, toolProviders: [provider] });
    const result = await exec.run({
      agentType: 'chat',
      messages: [{ role: 'user', content: 'hi' }],
      maxIterations: 30,
    });
    expect(result.status).toBe('completed');
    expect(provider.calls).toBe(12);
    expect(result.traces.filter((t) => String(t.error ?? '').startsWith('guard:'))).toHaveLength(0);
  });

  it('tells the model when the run is nearly out of turns, and not before', async () => {
    const provider = echoProvider('data');
    const recordedRequests: { messages: { role: string; content: unknown }[] }[] = [];
    const llm = makeStubLLM({
      scriptedChat: [call('c1', 'a'), call('c2', 'b'), call('c3', 'c'), { content: 'done' }],
      recordedRequests: recordedRequests as never,
    });
    const exec = new AgentExecutor({ registry, llm, toolProviders: [provider] });
    await exec.run({
      agentType: 'chat',
      messages: [{ role: 'user', content: 'hi' }],
      maxIterations: 5,
    });
    const toolResults = (recordedRequests.at(-1)?.messages ?? [])
      .filter((m) => m.role === 'tool')
      .map((m) => String(m.content));
    // Every result carries the turn number; turn 1 of 5 leaves 4: no urgency.
    // Turn 2 leaves 3, turn 3 leaves 2: told to finish.
    expect(toolResults[0]).toBe('data\n\n[loop: turn 1 of 5.]');
    expect(toolResults[1]).toContain('[loop: turn 2 of 5, 3 turns left in this run.');
    expect(toolResults[2]).toContain('[loop: turn 3 of 5, 2 turns left in this run.');
    expect(toolResults[2]).toContain('before reading anything more');
  });

  it('on a long run, asks to save at halfway and to finish with 15% left', () => {
    expect(loopTurnNote(0, 100)).toBe('\n\n[loop: turn 1 of 100.]');
    expect(loopTurnNote(48, 100)).toBe('\n\n[loop: turn 49 of 100.]');
    expect(loopTurnNote(49, 100)).toContain('[loop: turn 50 of 100. Half the run is spent');
    expect(loopTurnNote(83, 100)).toContain('Half the run is spent');
    expect(loopTurnNote(84, 100)).toContain('[loop: turn 85 of 100, 15 turns left in this run.');
    expect(loopTurnNote(99, 100)).toContain('this was the last turn of the run');
    // A short run keeps the fixed three-turn note and no halfway note.
    expect(loopTurnNote(0, 5)).toBe('\n\n[loop: turn 1 of 5.]');
    expect(loopTurnNote(1, 5)).toContain('3 turns left');
    expect(loopTurnNote(9, 19)).toBe('\n\n[loop: turn 10 of 19.]');
  });

  it('uses the earlier time checkpoint even while few turns are spent', () => {
    const time = (elapsedMs: number) => ({ elapsedMs, timeoutMs: 3_600_000 });
    expect(loopTurnNote(2, 90, time(1_799_000))).not.toContain('save what runs');
    expect(loopTurnNote(2, 90, time(1_800_000))).toContain('1800 seconds remaining');
    expect(loopTurnNote(2, 90, time(1_800_000))).toContain('Half the run is spent');
    expect(loopTurnNote(2, 90, time(3_059_000))).not.toContain('before reading anything more');
    expect(loopTurnNote(2, 90, time(3_060_000))).toContain('540 seconds remaining');
    expect(loopTurnNote(2, 90, time(3_060_000))).toContain('before reading anything more');
    expect(loopTurnNote(2, 90, time(3_700_000))).toContain('0 seconds remaining');
  });

  it('keeps turn-first finish guidance and legacy no-timeout notes', () => {
    expect(loopTurnNote(84, 100, { elapsedMs: 100_000, timeoutMs: 3_600_000 })).toContain(
      '15 turns left in this run',
    );
    expect(loopTurnNote(84, 100, { elapsedMs: 100_000, timeoutMs: 3_600_000 })).toContain(
      'before reading anything more',
    );
    expect(loopTurnNote(2, 90)).toBe('\n\n[loop: turn 3 of 90.]');
  });

  it.each(['success', 'isError', 'throw', 'missing', 'malformed'] as const)(
    'samples remaining time after a slow %s tool response',
    async (mode) => {
      let now = 1_000_000;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      const recordedRequests: import('./llm-client.js').ChatRequest[] = [];
      const provider = echoProvider('data');
      provider.executeTool = () => {
        now += 1_560_000;
        if (mode === 'throw') throw new Error('failed');
        return Promise.resolve({ content: 'data', isError: mode === 'isError' });
      };
      const toolCall: ChatResult = call('c1', 'slow');
      if (mode === 'malformed') toolCall.tool_calls![0]!.args = { [MALFORMED_TOOL_ARGS]: '{' };
      const stub = makeStubLLM({ scriptedChat: [toolCall, { content: 'done' }], recordedRequests });
      const llm = {
        ...stub,
        chat: async (...args: Parameters<typeof stub.chat>) => {
          if (recordedRequests.length === 0)
            now += mode === 'missing' || mode === 'malformed' ? 3_060_000 : 1_500_000;
          return stub.chat(...args);
        },
      };
      try {
        const exec = new AgentExecutor({
          registry,
          llm,
          toolProviders: mode === 'missing' ? [] : [provider],
        });
        const result = await exec.run({
          agentType: 'chat',
          messages: [{ role: 'user', content: 'hi' }],
          maxIterations: 90,
          timeBudget: { startedAtMs: 1_000_000, timeoutMs: 3_600_000 },
        });
        const tool = recordedRequests.at(-1)?.messages.find((m) => m.role === 'tool');
        expect(tool?.content).toContain('turn 1 of 90');
        expect(tool?.content).toContain('540 seconds remaining');
        expect(tool?.content).toContain('before reading anything more');
        expect(result.status).toBe('completed');
        expect(result.hitIterationCap).toBe(false);
      } finally {
        clock.mockRestore();
      }
    },
  );

  it.each([
    { startedAtMs: Number.NaN, timeoutMs: 1000 },
    { startedAtMs: 0, timeoutMs: Number.POSITIVE_INFINITY },
    { startedAtMs: 0, timeoutMs: 0 },
    { startedAtMs: 0, timeoutMs: -1 },
  ])('rejects invalid advisory timing inputs: %j', async (timeBudget) => {
    const exec = new AgentExecutor({ registry, llm: makeStubLLM() });
    await expect(exec.run({ agentType: 'chat', messages: [], timeBudget })).rejects.toThrow(
      'timeBudget',
    );
  });

  it('retains the exact unknown-tool response without a time budget', async () => {
    const recordedRequests: import('./llm-client.js').ChatRequest[] = [];
    const llm = makeStubLLM({
      scriptedChat: [call('a', 'missing'), { content: 'done' }],
      recordedRequests,
    });
    const exec = new AgentExecutor({ registry, llm });
    await exec.run({ agentType: 'chat', messages: [], maxIterations: 90 });
    expect(recordedRequests.at(-1)!.messages.find((m) => m.role === 'tool')!.content).toBe(
      'Tool "echo" has no registered provider',
    );
  });

  it('refreshes the deadline note for each tool in a batch', async () => {
    let now = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const recordedRequests: import('./llm-client.js').ChatRequest[] = [];
    const provider = echoProvider('data');
    provider.executeTool = () => {
      now += 450_000;
      return Promise.resolve({ content: 'data', isError: false });
    };
    const llm = makeStubLLM({
      scriptedChat: [
        {
          content: '',
          tool_calls: [
            { id: 'a', name: 'echo', args: { q: 'a' } },
            { id: 'b', name: 'echo', args: { q: 'b' } },
          ],
        },
        { content: 'done' },
      ],
      recordedRequests,
    });
    try {
      const exec = new AgentExecutor({ registry, llm, toolProviders: [provider] });
      await exec.run({
        agentType: 'chat',
        messages: [],
        maxIterations: 90,
        timeBudget: { startedAtMs: 0, timeoutMs: 1_000_000 },
      });
      const tools = recordedRequests.at(-1)!.messages.filter((m) => m.role === 'tool');
      expect(tools[0]!.content).toContain('550 seconds remaining');
      expect(tools[0]!.content).not.toContain('before reading anything more');
      expect(tools[1]!.content).toContain('100 seconds remaining');
      expect(tools[1]!.content).toContain('before reading anything more');
    } finally {
      clock.mockRestore();
    }
  });

  it('answers a tool call with malformed arguments with a tool error and lets the run go on', async () => {
    const provider = echoProvider('data');
    const recordedRequests: { messages: { role: string; content: unknown }[] }[] = [];
    const llm = makeStubLLM({
      scriptedChat: [
        {
          content: '',
          tool_calls: [{ id: 'c1', name: 'echo', args: { [MALFORMED_TOOL_ARGS]: '{"q": ' } }],
        },
        call('c2', 'again'),
        { content: 'done' },
      ],
      recordedRequests: recordedRequests as never,
    });
    const exec = new AgentExecutor({ registry, llm, toolProviders: [provider] });
    const result = await exec.run({
      agentType: 'chat',
      messages: [{ role: 'user', content: 'hi' }],
      maxIterations: 5,
    });
    expect(result.status).toBe('completed');
    expect(provider.calls).toBe(1);
    const toolResults = (recordedRequests.at(-1)?.messages ?? [])
      .filter((m) => m.role === 'tool')
      .map((m) => String(m.content));
    expect(toolResults[0]).toContain('were not valid JSON');
    expect(toolResults[0]).toContain('Send it again');
    expect(toolResults[1]).toContain('data');
  });

  it('refuses a call whose arguments are a compaction placeholder, naming it', async () => {
    const provider = echoProvider('data');
    const recordedRequests: { messages: { role: string; content: unknown }[] }[] = [];
    const llm = makeStubLLM({
      scriptedChat: [
        {
          content: '',
          tool_calls: [
            { id: 'c1', name: 'echo', args: { __compacted: '1965 chars of arguments elided' } },
          ],
        },
        call('c2', 'again'),
        { content: 'done' },
      ],
      recordedRequests: recordedRequests as never,
    });
    const exec = new AgentExecutor({ registry, llm, toolProviders: [provider] });
    const result = await exec.run({
      agentType: 'chat',
      messages: [{ role: 'user', content: 'hi' }],
      maxIterations: 5,
    });
    expect(result.status).toBe('completed');
    expect(provider.calls).toBe(1);
    const toolResults = (recordedRequests.at(-1)?.messages ?? [])
      .filter((m) => m.role === 'tool')
      .map((m) => String(m.content));
    expect(toolResults[0]).toContain('placeholder');
    expect(toolResults[0]).toContain('Write every argument out in full');
    expect(toolResults[1]).toContain('data');
  });

  it('caps an oversized tool result before it enters the conversation', async () => {
    const provider = echoProvider('x'.repeat(50_000));
    const recordedRequests: import('./llm-client.js').ChatRequest[] = [];
    const llm = makeStubLLM({
      scriptedChat: [call('c1', 'big'), { content: 'done' }],
      recordedRequests,
    });
    const exec = new AgentExecutor({
      registry,
      llm,
      toolProviders: [provider],
      toolGuards: { maxToolResultChars: 1000 },
    });
    const result = await exec.run({
      agentType: 'chat',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(result.status).toBe('completed');
    const toolMsg = recordedRequests.at(-1)?.messages.find((m) => m.role === 'tool');
    expect(toolMsg?.content.length).toBeLessThan(1200);
    expect(toolMsg?.content).toContain('tool result truncated');
  });
});
