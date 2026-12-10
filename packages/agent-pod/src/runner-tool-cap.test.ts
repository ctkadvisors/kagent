/**
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Chris Knuteson
 */

import { describe, expect, it } from 'vitest';
import { effectiveMaxToolResultChars } from './runner.js';

describe('effectiveMaxToolResultChars', () => {
  it('expands tool result cap to 64k for >=128k context models and keeps 16k for smaller windows', () => {
    expect(effectiveMaxToolResultChars(262_144)).toBe(64_000);
    expect(effectiveMaxToolResultChars(131_072)).toBe(64_000);
    expect(effectiveMaxToolResultChars(65_536)).toBe(16_000);
    expect(effectiveMaxToolResultChars(undefined)).toBe(16_000);
  });
});
