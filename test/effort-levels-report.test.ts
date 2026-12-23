// test/effort-levels-report.test.ts
// `/router levels` (docs/plans/2026-12-21-effort-aware-benchmark.md, decision
// 3): what AA measured per effort level, from the two level stores.

import { describe, it, expect } from 'vitest';
import { formatEffortLevels } from '../src/effort-levels-report.ts';

const cache = {
  gdpval_levels: {
    'sonnet-5@max': 1838.4,
    'sonnet-5@low': 1185.2,
    'sonnet-5@medium': 1500,
    'opus-5@high': 1700,
    'opus-5@max': 1900,
    'single@high': 1000,
  },
  capability_levels: {
    'sonnet-5@low': { briefcase: 1268, coding: 606.06 },
    'sonnet-5@max': { briefcase: 1804, coding: 1954.55, reasoning: 45 },
  },
};

describe('formatEffortLevels', () => {
  it('lists a slug per effort level, lowest level first, rounded', () => {
    const out = formatEffortLevels(cache, 'sonnet');
    expect(out).toContain('sonnet-5');
    expect(out).toMatch(/gdpval\s+low 1185 · medium 1500 · max 1838/);
    expect(out).toMatch(/briefcase\s+low 1268 · max 1804/);
    expect(out).toMatch(/coding\s+low 606 · max 1955/);
    expect(out).toMatch(/reasoning\s+max 45/);
  });

  it('filters by substring of the slug and leaves other slugs out', () => {
    const out = formatEffortLevels(cache, 'opus');
    expect(out).toContain('opus-5');
    expect(out).not.toContain('sonnet-5');
  });

  it('without a filter shows only slugs with two or more levels', () => {
    const out = formatEffortLevels(cache, '');
    expect(out).toContain('sonnet-5');
    expect(out).toContain('opus-5');
    expect(out).not.toContain('single');
  });

  it('with a filter a single-level slug is shown too', () => {
    expect(formatEffortLevels(cache, 'single')).toMatch(/gdpval\s+high 1000/);
  });

  it('caps the list and says how many more there are', () => {
    const many = Object.fromEntries(
      Array.from({ length: 5 }, (_, i) => [`m${i}@low`, 1]).concat(
        Array.from({ length: 5 }, (_, i) => [`m${i}@max`, 2])
      )
    );
    const out = formatEffortLevels({ gdpval_levels: many }, '', 3);
    expect(out.match(/^m\d/gm)).toHaveLength(3);
    expect(out).toContain('+2 more');
  });

  it('says so when no level data exists, and when the filter matches nothing', () => {
    expect(formatEffortLevels({}, '')).toMatch(/no effort-level data/i);
    expect(formatEffortLevels(cache, 'zzz')).toMatch(/no slug matches "zzz"/i);
  });

  it('ignores a hostile level key without an @ or with an unknown level', () => {
    const out = formatEffortLevels(
      { gdpval_levels: { 'a@low': 1, 'a@max': 2, '__proto__@low': 3, 'b@bogus': 4, nolevel: 5 } },
      ''
    );
    expect(out).toContain('a');
    expect(out).not.toContain('bogus');
    expect(out).not.toContain('nolevel');
  });
});
