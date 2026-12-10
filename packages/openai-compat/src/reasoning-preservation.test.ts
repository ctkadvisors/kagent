/**
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Chris Knuteson
 */

import { describe, expect, it } from 'vitest';
import { mapOpenAIResponseToChatResult } from './response-mapper.js';
import { buildOpenAIRequestBody, toOpenAIWireMessage } from './request-builder.js';

describe('reasoning preservation across OpenAI-compat boundary', () => {
  it('preserves message.reasoning alongside content and tool_calls', () => {
    const res = mapOpenAIResponseToChatResult({
      choices: [
        {
          message: {
            role: 'assistant',
            content: 'Let me check that file.',
            reasoning: 'Step 1: inspect executor.ts lines 440-590.',
            tool_calls: [
              {
                id: 'tc_1',
                type: 'function',
                function: { name: 'read_file', arguments: '{"path":"a.ts"}' },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
    });
    expect(res.content).toBe('Let me check that file.');
    expect(res.reasoning).toBe('Step 1: inspect executor.ts lines 440-590.');
    expect(res.tool_calls).toHaveLength(1);
  });

  it('reads llama.cpp/Basalt reasoning_content when reasoning is absent', () => {
    const res = mapOpenAIResponseToChatResult({
      choices: [
        {
          message: {
            role: 'assistant',
            content: '42',
            reasoning_content: 'Computed 6 * 7 = 42.',
          },
          finish_reason: 'stop',
        },
      ],
    });
    expect(res.content).toBe('42');
    expect(res.reasoning).toBe('Computed 6 * 7 = 42.');
  });

  it('falls back to reasoning as content only when content is empty and no tool_calls exist', () => {
    const res = mapOpenAIResponseToChatResult({
      choices: [
        {
          message: {
            role: 'assistant',
            content: '',
            reasoning: 'Ran out of tokens mid-thought.',
          },
          finish_reason: 'length',
        },
      ],
    });
    expect(res.content).toBe('Ran out of tokens mid-thought.');
    expect(res.reasoning).toBeUndefined();
  });

  it('forwards assistant reasoning as reasoning_content on multi-turn echo-back', () => {
    const wire = toOpenAIWireMessage({
      role: 'assistant',
      content: 'Calling tool',
      reasoning: 'Need to verify SHA first.',
      tool_calls: [{ id: 'c1', name: 'git_log', args: {} }],
    });
    expect(wire.reasoning_content).toBe('Need to verify SHA first.');
    expect(wire.tool_calls).toHaveLength(1);

    const body = buildOpenAIRequestBody(
      {
        messages: [
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: 'ok', reasoning: 'thinking step' },
        ],
      },
      'qwen4-35b',
      { stream: false },
    );
    expect(body.messages[1]?.reasoning_content).toBe('thinking step');
  });
});
