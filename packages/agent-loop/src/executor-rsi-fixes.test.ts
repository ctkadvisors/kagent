/**
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Chris Knuteson
 */

import { describe, expect, it } from 'vitest';
import { AgentExecutor, KEEP_RECENT_TOOL_RESULTS, compactConversation } from './executor.js';
import { AgentRegistry } from './registry.js';
import type { ChatMessage, ChatRequest, ChatResult, LLMClient } from './llm-client.js';
import type { ToolProvider } from './tool-provider.js';

function makeRegistry(): AgentRegistry {
  const registry = new AgentRegistry();
  registry.register({
    type: 'worker',
    name: 'worker',
    description: 'test worker',
    skills: [],
    systemPrompt: 'You are a test worker.',
    defaultModel: 'qwen4-35b',
  });
  return registry;
}

describe('AgentExecutor RSI harness fixes', () => {
  it('preserves full-fidelity (>700 char) traces, tool_calls metadata, and reasoning without 700-char shredding', async () => {
    const longContent = 'A'.repeat(1500) + 'TAIL_MARKER';
    const longReasoning = 'R'.repeat(1200) + 'REASONING_TAIL';
    const seenRequests: ChatRequest[] = [];
    const responses: ChatResult[] = [
      {
        content: 'Calling tool with detail.',
        reasoning: longReasoning,
        tool_calls: [{ id: 'call_1', name: 'echo', args: { payload: 'x'.repeat(900) } }],
        usage: { inputTokens: 100, outputTokens: 200 },
        stopReason: 'tool_use',
      },
      {
        content: longContent,
        reasoning: 'Final check passed.',
        usage: { inputTokens: 300, outputTokens: 400 },
        stopReason: 'end_turn',
      },
    ];
    let idx = 0;
    const llm: LLMClient = {
      chat: (req) => {
        seenRequests.push({ ...req, messages: req.messages.map((m) => ({ ...m })) });
        const next = responses[idx++];
        if (!next) throw new Error('unexpected call');
        return Promise.resolve(next);
      },
      chatStream: async function* () {
        await Promise.resolve();
        yield {};
      },
      countTokens: () => 100,
    };
    const toolProvider: ToolProvider = {
      id: 'test-tools',
      describeTools: () => [{ name: 'echo', description: 'echo', inputSchema: {} }],
      executeTool: () =>
        Promise.resolve({ content: 'echo-output-' + 'Z'.repeat(900), isError: false }),
    };

    const exec = new AgentExecutor({
      registry: makeRegistry(),
      llm,
      toolProviders: [toolProvider],
    });
    const result = await exec.run({
      agentType: 'worker',
      messages: [{ role: 'user', content: 'start' }],
    });

    expect(result.status).toBe('completed');
    // Turn 1 received Turn 0's assistant reasoning in chat history
    expect(
      seenRequests[1]?.messages.some(
        (m) => m.role === 'assistant' && m.reasoning === longReasoning,
      ),
    ).toBe(true);

    const llmTraces = result.traces.filter((t) => t.trace_type === 'llm_call');
    expect(llmTraces).toHaveLength(2);
    expect(llmTraces[0]?.output_reasoning).toBe(longReasoning);
    expect(llmTraces[1]?.output_content).toBe(longContent);
    // input_messages on turn 1 preserves tool_calls and tool_call_id instead of stripping them
    const turn1Input = llmTraces[1]?.input_messages ?? '';
    expect(turn1Input).toContain('call_1');
    expect(turn1Input).toContain('echo-output-');
    expect(turn1Input).toContain('REASONING_TAIL');
  });

  it('retains compact head/tail preview on compacted tool results and strips old reasoning first', () => {
    const msgs: ChatMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: 'step 1',
        reasoning: 'X'.repeat(5000),
        tool_calls: [{ id: 'c1', name: 'read_file', args: { path: 'a.py' } }],
      },
      {
        role: 'tool',
        tool_call_id: 'c1',
        name: 'read_file',
        content: 'HEAD_SHA_12345 ' + 'M'.repeat(4000) + ' EXIT_CODE_0_TAIL',
      },
    ];
    for (let i = 0; i < KEEP_RECENT_TOOL_RESULTS; i++) {
      msgs.push({
        role: 'assistant',
        content: `recent ${String(i)}`,
        tool_calls: [{ id: `r${String(i)}`, name: 'noop', args: {} }],
      });
      msgs.push({ role: 'tool', tool_call_id: `r${String(i)}`, name: 'noop', content: 'ok' });
    }
    const compacted = compactConversation(msgs, 1500, 0.25);
    expect(compacted).toBeGreaterThan(0);
    // Old reasoning was stripped to reclaim space
    expect(msgs[2]?.reasoning).toBeUndefined();
    // Compacted tool result preserves key head and tail preview markers
    expect(msgs[3]?.content).toContain('[compacted: an earlier tool result of read_file');
    expect(msgs[3]?.content).toContain('HEAD_SHA_12345');
    expect(msgs[3]?.content).toContain('EXIT_CODE_0_TAIL');
  });

  it('compacts instead of terminally refusing when prior callInput + callOutput crossed safety threshold', async () => {
    let calls = 0;
    const llm: LLMClient = {
      chat: () => {
        calls += 1;
        if (calls <= 8) {
          // On turn 8, inputTokens (550) + outputTokens (420) = 970 >= 0.95 * 1000,
          // even though inputTokens alone (550) was below COMPACT_AT (600).
          return Promise.resolve({
            content: 'working',
            tool_calls: [{ id: `c${String(calls)}`, name: 'big', args: {} }],
            usage: { inputTokens: calls === 8 ? 550 : 200, outputTokens: calls === 8 ? 420 : 50 },
            stopReason: 'tool_use',
          });
        }
        return Promise.resolve({
          content: 'all done after compaction',
          usage: { inputTokens: 300, outputTokens: 20 },
          stopReason: 'end_turn',
        });
      },
      chatStream: async function* () {
        await Promise.resolve();
        yield {};
      },
      countTokens: () => 100,
    };
    const toolProvider: ToolProvider = {
      id: 'big-tools',
      describeTools: () => [{ name: 'big', description: 'big', inputSchema: {} }],
      executeTool: () => Promise.resolve({ content: 'B'.repeat(400), isError: false }),
    };

    const exec = new AgentExecutor({
      registry: makeRegistry(),
      llm,
      toolProviders: [toolProvider],
    });
    const result = await exec.run({
      agentType: 'worker',
      messages: [{ role: 'user', content: 'run' }],
      contextWindowTokens: 1000,
    });
    expect(result.status).toBe('completed');
    expect(result.finalContent).toBe('all done after compaction');
    expect(calls).toBe(9);
  });
});
