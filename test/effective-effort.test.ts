// test/effective-effort.test.ts
// The level Pi will actually run (docs/adr/0038-effort-level-as-scoring-
// dimension.md, Decision 3): pi-ai's clampThinkingLevel, not the requested one.

import { describe, it, expect } from 'vitest';
import { effectiveEffortLevel } from '../src/effective-effort.ts';

const model = (over: Record<string, unknown>): any => ({
  id: 'm',
  provider: 'p',
  api: 'openai-completions',
  ...over,
});

describe('effectiveEffortLevel', () => {
  it('a model without reasoning runs at off', () => {
    expect(effectiveEffortLevel(model({ reasoning: false }), 'high')).toBe('off');
  });

  it('keeps a supported level', () => {
    expect(effectiveEffortLevel(model({ reasoning: true }), 'medium')).toBe('medium');
  });

  it('clamps UP first when the level is unsupported', () => {
    const m = model({ reasoning: true, thinkingLevelMap: { minimal: null } });
    expect(effectiveEffortLevel(m, 'minimal')).toBe('low');
  });

  it('clamps down when nothing higher is supported', () => {
    // xhigh and max need a mapping; without one they are unsupported
    expect(effectiveEffortLevel(model({ reasoning: true }), 'max')).toBe('high');
  });
});
