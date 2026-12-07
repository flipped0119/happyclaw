import { describe, expect, test } from 'vitest';

import {
  DEFAULT_SESSIONS_PAGE_LIMIT,
  MAX_SESSIONS_PAGE_LIMIT,
  parseClampedInt,
  parseSessionPageLimit,
} from '../src/session-list-pagination.js';

describe('parseSessionPageLimit', () => {
  test('absent or blank means no paging', () => {
    expect(parseSessionPageLimit(undefined)).toBeNull();
    expect(parseSessionPageLimit('')).toBeNull();
    expect(parseSessionPageLimit('   ')).toBeNull();
  });

  test('integers are clamped to 1..200', () => {
    expect(parseSessionPageLimit('50')).toBe(50);
    expect(parseSessionPageLimit(' 7 ')).toBe(7);
    expect(parseSessionPageLimit('+3')).toBe(3);
    expect(parseSessionPageLimit('0')).toBe(1);
    expect(parseSessionPageLimit('-5')).toBe(1);
    expect(parseSessionPageLimit('999')).toBe(MAX_SESSIONS_PAGE_LIMIT);
  });

  test('non-integers fall back to the default page size', () => {
    expect(parseSessionPageLimit('abc')).toBe(DEFAULT_SESSIONS_PAGE_LIMIT);
    expect(parseSessionPageLimit('1.5')).toBe(DEFAULT_SESSIONS_PAGE_LIMIT);
    expect(parseSessionPageLimit('1e3')).toBe(DEFAULT_SESSIONS_PAGE_LIMIT);
  });
});

describe('parseClampedInt', () => {
  test('clamps within bounds and falls back on non-integers', () => {
    expect(parseClampedInt('10', 0, 0, 5)).toBe(5);
    expect(parseClampedInt('-1', 0, 0, 5)).toBe(0);
    expect(parseClampedInt('x', 3, 0, 5)).toBe(3);
  });
});
