/**
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Chris Knuteson
 */

import { describe, expect, it } from 'vitest';
import { effectiveMaxToolResultChars } from './runner.js';

describe('effectiveMaxToolResultChars', () => {
  it('scales tool result cap by context window (128 KiB >=512k, 64 KiB >=128k, 32 KiB otherwise)', () => {
    expect(effectiveMaxToolResultChars(1_000_000)).toBe(131_072);
    expect(effectiveMaxToolResultChars(512_000)).toBe(131_072);
    expect(effectiveMaxToolResultChars(262_144)).toBe(65_536);
    expect(effectiveMaxToolResultChars(131_072)).toBe(65_536);
    expect(effectiveMaxToolResultChars(128_000)).toBe(65_536);
    expect(effectiveMaxToolResultChars(65_536)).toBe(32_000);
    expect(effectiveMaxToolResultChars(undefined)).toBe(32_000);
  });
});
