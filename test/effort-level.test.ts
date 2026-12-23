// test/effort-level.test.ts
// Pins the shared effort-level parser (ADR-0038; docs/plans/2026-12-21-effort-aware-benchmark.md,
// step (a)). The same rule reads the GDPval display-name parenthesis and the
// models-page `suffix`: comma-separated tokens, a level token matched exactly
// (case-insensitive), "Default Fallback" is a marker, "Non-reasoning" is `off`,
// and anything else carries no level.

import { describe, it, expect } from 'vitest';
import {
  effortKey,
  levelOfDisplayName,
  nearestMeasuredLevel,
  parseEffortLevel,
  valueAtLevel,
} from '../src/effort-level.ts';
import type { EffortLevel } from '../src/effort-level.ts';

describe('parseEffortLevel — level tokens', () => {
  it.each([
    ['Minimal', 'minimal'],
    ['Low', 'low'],
    ['Medium', 'medium'],
    ['High', 'high'],
    ['Xhigh', 'xhigh'],
    ['Max', 'max'],
  ])('%s → %s', (text, level) => {
    expect(parseEffortLevel(text)).toBe(level);
  });

  it('matches case-insensitively', () => {
    expect(parseEffortLevel('max')).toBe('max');
    expect(parseEffortLevel('HIGH')).toBe('high');
  });
});

describe('parseEffortLevel — decorations', () => {
  it('ignores "Default Fallback" (a marker, not a level)', () => {
    expect(parseEffortLevel('High, Default Fallback')).toBe('high');
    expect(parseEffortLevel('Max, Default Fallback')).toBe('max');
  });

  it('finds the level among other tokens', () => {
    expect(parseEffortLevel('Daybreak Blue, max')).toBe('max');
    expect(parseEffortLevel('Max, Based on GLM-5.3')).toBe('max');
    expect(parseEffortLevel('High, Based on gpt-oss-120b')).toBe('high');
    expect(parseEffortLevel('Low, Reasoning')).toBe('low');
  });

  it('maps "Non-reasoning" to off', () => {
    expect(parseEffortLevel('Non-reasoning')).toBe('off');
  });
});

describe('parseEffortLevel — no level', () => {
  it.each([
    'Reasoning',
    'Persistent',
    '64K Context',
    'Beta',
    '2026-12-01',
    'Based on gpt-oss-120b',
  ])('%s carries no level', (text) => {
    expect(parseEffortLevel(text)).toBeNull();
  });

  it('matches whole tokens only, not substrings', () => {
    expect(parseEffortLevel('Maximum')).toBeNull();
    expect(parseEffortLevel('Highlights')).toBeNull();
  });

  it('does not read inherited object keys as levels', () => {
    expect(parseEffortLevel('constructor')).toBeNull();
    expect(parseEffortLevel('toString')).toBeNull();
    expect(parseEffortLevel('__proto__')).toBeNull();
  });

  it('treats a missing or empty variant as no level', () => {
    expect(parseEffortLevel(null)).toBeNull();
    expect(parseEffortLevel(undefined)).toBeNull();
    expect(parseEffortLevel('')).toBeNull();
  });
});

describe('levelOfDisplayName', () => {
  it.each([
    ['Claude Sonnet 5.5 (low)', 'low'],
    ['Claude Sonnet 5.5 (Max, Default Fallback)', 'max'],
    ['GLM-5.2 (max)', 'max'],
    ['GPT-5 (Non-reasoning)', 'off'],
    ['Foo (Beta) (high)', 'high'],
  ])('%s → %s', (name, level) => {
    expect(levelOfDisplayName(name)).toBe(level);
  });

  it('is null without a level in the trailing parenthesis', () => {
    expect(levelOfDisplayName('Claude Opus 4.5')).toBeNull();
    expect(levelOfDisplayName('Gamma (Reasoning)')).toBeNull();
    expect(levelOfDisplayName('Foo (high) Preview')).toBeNull();
    expect(levelOfDisplayName('Foo (Preview)')).toBeNull();
  });
});

describe('effortKey', () => {
  it('joins slug and level with @', () => {
    expect(effortKey('claude-sonnet-5-5', 'low')).toBe('claude-sonnet-5-5@low');
  });
});

const set = (...levels: EffortLevel[]): ReadonlySet<EffortLevel> => new Set(levels);

describe('nearestMeasuredLevel', () => {
  it('returns the wanted level when it is measured', () => {
    expect(nearestMeasuredLevel(set('low', 'high', 'max'), 'high')).toBe('high');
  });

  it('prefers the nearest LOWER measured level', () => {
    expect(nearestMeasuredLevel(set('low', 'max'), 'xhigh')).toBe('low');
    expect(nearestMeasuredLevel(set('low', 'medium', 'max'), 'high')).toBe('medium');
  });

  it('falls to the nearest higher level only when nothing lower is measured', () => {
    expect(nearestMeasuredLevel(set('low', 'high'), 'minimal')).toBe('low');
    expect(nearestMeasuredLevel(set('max'), 'low')).toBe('max');
    expect(nearestMeasuredLevel(set('medium', 'max'), 'off')).toBe('medium');
  });

  it('is null when nothing is measured', () => {
    expect(nearestMeasuredLevel(set(), 'high')).toBeNull();
  });

  it('`off` is a different mode, not a lower grade: it never answers for a level with reasoning on', () => {
    expect(nearestMeasuredLevel(set('off'), 'high')).toBeNull();
    expect(nearestMeasuredLevel(set('off', 'medium'), 'low')).toBe('medium');
    expect(nearestMeasuredLevel(set('off', 'low'), 'off')).toBe('off');
    expect(nearestMeasuredLevel(set('low'), 'off')).toBe('low');
  });
});

describe('valueAtLevel', () => {
  const table = { 'a@low': 100, 'a@max': 300, 'b@high': 5 } as Record<string, number>;
  const id = (v: number): number => v;

  it('reads the entry at the wanted level', () => {
    expect(valueAtLevel(table, 'a', 'low', id)).toBe(100);
  });

  it('uses the nearest lower measured level when the wanted one is missing', () => {
    expect(valueAtLevel(table, 'a', 'xhigh', id)).toBe(100);
  });

  it('is null for a slug without entries', () => {
    expect(valueAtLevel(table, 'c', 'low', id)).toBeNull();
  });

  it('ignores entries that carry no value', () => {
    const t = { 'a@low': { x: 1 }, 'a@max': { y: 2 } } as Record<
      string,
      { x?: number; y?: number }
    >;
    expect(valueAtLevel(t, 'a', 'max', (e) => e.x)).toBe(1); // only `low` carries x
  });

  it('does not read inherited keys', () => {
    expect(valueAtLevel({}, 'constructor', 'low', id)).toBeNull();
    expect(valueAtLevel({}, '__proto__', 'low', id)).toBeNull();
  });
});
