/**
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Chris Knuteson
 */

import { describe, expect, it } from 'vitest';
import { formatLlmCallAttrs } from './langfuse-otel-format.js';

describe('formatLlmCallAttrs reasoning output', () => {
  it('includes output_reasoning in langfuse.observation.output in full mode', () => {
    const attrs = formatLlmCallAttrs(
      {
        schema_version: '1',
        run_id: 'r1',
        sequence: 1,
        trace_type: 'llm_call',
        timestamp_ms: 1000,
        latency_ms: 10,
        output_content: 'Done.',
        output_reasoning: 'Verified every check before concluding.',
      },
      'full',
    );
    const parsed = JSON.parse(String(attrs['langfuse.observation.output'])) as Record<
      string,
      unknown
    >;
    expect(parsed.content).toBe('Done.');
    expect(parsed.reasoning).toBe('Verified every check before concluding.');
  });
});
