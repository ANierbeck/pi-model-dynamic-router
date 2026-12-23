// test/group-bounds.test.ts
// The `/router` line naming a group's floors and caps and their form
// (ADR-0040): absolute numbers and pct-of-pool values side by side, so a
// user can tell which one is active.

import { describe, it, expect } from 'vitest';
import { describeGroupBounds, tieredLabel } from '../src/group-bounds.ts';
import type { Group } from '../src/types.ts';

const g = (extra: Partial<Group>): Group => ({ method: 'best', ...extra });

describe('describeGroupBounds', () => {
  it('is null for a group without a floor or cap', () => {
    expect(describeGroupBounds(g({}))).toBeNull();
    expect(describeGroupBounds(g({ min_gdpval: 0, min_gdpval_pct: 0 }))).toBeNull();
  });

  it('names an absolute floor and cap', () => {
    expect(describeGroupBounds(g({ min_gdpval: 1630, max_gdpval: 1700 }))).toBe(
      'GDPval ≥ 1630, ≤ 1700'
    );
  });

  it('names the pct forms as a share of the pool best', () => {
    expect(describeGroupBounds(g({ min_gdpval_pct: 90, max_gdpval_pct: 96 }))).toBe(
      'GDPval ≥ 90% of pool best, ≤ 96% of pool best'
    );
  });

  it('shows both forms when both are set (they all apply)', () => {
    expect(describeGroupBounds(g({ min_gdpval: 1000, min_gdpval_pct: 70 }))).toBe(
      'GDPval ≥ 1000, ≥ 70% of pool best'
    );
  });

  it('names the score_by column floors', () => {
    expect(describeGroupBounds(g({ score_by: 'coding', min_score: 40, min_score_pct: 85 }))).toBe(
      'coding ≥ 40, ≥ 85% of pool best'
    );
  });

  it('combines the GDPval and the column part', () => {
    expect(
      describeGroupBounds(g({ min_gdpval_pct: 50, score_by: 'reasoning', min_score: 35 }))
    ).toBe('GDPval ≥ 50% of pool best · reasoning ≥ 35');
  });

  it('a score floor on a gdpval-ranked group is not shown (it has no effect there)', () => {
    expect(describeGroupBounds(g({ min_score: 35 }))).toBeNull();
  });
});

describe('tieredLabel', () => {
  it('names the pct floor when the absolute floor is off', () => {
    expect(tieredLabel(g({ min_gdpval: 0, min_gdpval_pct: 50 }))).toBe('tiered ≥50%');
  });

  it('names the absolute floor otherwise, zero included', () => {
    expect(tieredLabel(g({ min_gdpval: 900, min_gdpval_pct: 50 }))).toBe('tiered ≥900');
    expect(tieredLabel(g({ min_gdpval: 0 }))).toBe('tiered ≥0');
    expect(tieredLabel(g({}))).toBe('tiered ≥0%');
  });
});
