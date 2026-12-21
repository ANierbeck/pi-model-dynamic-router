// test/capability-drift.test.ts
// The per-column drift alarm (docs/plans/2026-12-21-capability-columns-from-
// models-page.md, solution 4): the capability columns went dead twice
// (2026-10-04, 2026-12-21) while the retention kept the stored values frozen,
// so nobody noticed. assessCapabilityColumns turns "a column stopped being
// filled" into state + a warning.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { CacheManager } from '../src/cache.js';
import { assessCapabilityColumns, type CapabilityColumnFill } from '../src/capability-drift.js';
import { CAPABILITY_COLUMNS } from '../src/types.js';

const T0 = '2026-12-01T00:00:00.000Z';
const T1 = '2026-12-21T00:00:00.000Z';

/** `n` profiles; `cols` lists the columns each of them carries. */
function profiles(n: number, cols: string[]): Record<string, Record<string, number>> {
  return Object.fromEntries(
    Array.from({ length: n }, (_, i) => [
      `slug-${i}`,
      Object.fromEntries(cols.map((c) => [c, 1000 + i])),
    ])
  );
}
const ALL = [...CAPABILITY_COLUMNS] as string[];
const fill = (count: number, at: string | null, stale = false) => ({
  count,
  last_good_at: at,
  stale,
});
const previous = (over: Partial<CapabilityColumnFill> = {}): CapabilityColumnFill => ({
  briefcase: fill(100, T0),
  coding: fill(100, T0),
  reasoning: fill(100, T0),
  ...over,
});

describe('assessCapabilityColumns', () => {
  it('first run with data: every column fresh, no warning', () => {
    const { next, warnings } = assessCapabilityColumns(profiles(5, ALL), undefined, T1);
    for (const c of CAPABILITY_COLUMNS) expect(next[c]).toEqual(fill(5, T1));
    expect(warnings).toEqual([]);
  });

  it('first run without any data: every column stale and never filled, one warning each', () => {
    const { next, warnings } = assessCapabilityColumns({}, undefined, T1);
    for (const c of CAPABILITY_COLUMNS) expect(next[c]).toEqual(fill(0, null, true));
    expect(warnings).toHaveLength(CAPABILITY_COLUMNS.length);
    for (const c of CAPABILITY_COLUMNS) expect(warnings.some((w) => w.includes(c))).toBe(true);
  });

  it('a column that dropped to zero turns stale, keeps count and last_good_at, and warns once', () => {
    const scraped = profiles(100, ['briefcase', 'reasoning']); // no coding
    const { next, warnings } = assessCapabilityColumns(scraped, previous(), T1);
    expect(next.coding).toEqual(fill(100, T0, true));
    expect(next.briefcase).toEqual(fill(100, T1));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('coding');
    expect(warnings[0]).toContain(T0);
    expect(warnings[0]).toContain('100');
  });

  it('a column below half of the previous count turns stale', () => {
    const scraped = profiles(100, ['briefcase', 'reasoning']);
    for (let i = 0; i < 49; i++) (scraped[`slug-${i}`] as Record<string, number>).coding = 1;
    const { next, warnings } = assessCapabilityColumns(scraped, previous(), T1);
    expect(next.coding).toEqual(fill(100, T0, true));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('49');
  });

  it('exactly half of the previous count is NOT stale (boundary)', () => {
    const scraped = profiles(100, ['briefcase', 'reasoning']);
    for (let i = 0; i < 50; i++) (scraped[`slug-${i}`] as Record<string, number>).coding = 1;
    const { next, warnings } = assessCapabilityColumns(scraped, previous(), T1);
    expect(next.coding).toEqual(fill(50, T1));
    expect(warnings).toEqual([]);
  });

  it('recovery: a stale column that is filled again turns fresh and updates count and date', () => {
    const { next, warnings } = assessCapabilityColumns(
      profiles(80, ALL),
      previous({ coding: fill(100, T0, true) }),
      T1
    );
    expect(next.coding).toEqual(fill(80, T1));
    expect(warnings).toEqual([]);
  });

  it('a column that never had data while the others are fine: only that column is stale', () => {
    const { next, warnings } = assessCapabilityColumns(
      profiles(10, ['briefcase', 'reasoning']),
      undefined,
      T1
    );
    expect(next.briefcase).toEqual(fill(10, T1));
    expect(next.reasoning).toEqual(fill(10, T1));
    expect(next.coding).toEqual(fill(0, null, true));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('coding');
    expect(warnings[0]).toContain('never');
  });

  it('a column that stays empty keeps its older last_good_at on repeated scans', () => {
    const first = assessCapabilityColumns({}, previous(), T1);
    const second = assessCapabilityColumns({}, first.next, '2026-12-22T00:00:00.000Z');
    expect(second.next.coding).toEqual(fill(100, T0, true));
  });

  it('does not mutate the previous state', () => {
    const prev = previous();
    const snapshot = JSON.stringify(prev);
    assessCapabilityColumns({}, prev, T1);
    expect(JSON.stringify(prev)).toBe(snapshot);
  });
});

describe('capability_column_fill persistence', () => {
  it('survives a restart through the scan cache file (characterization: it is a plain cache key)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-drift-'));
    try {
      const state = previous({ coding: fill(0, null, true) });
      const writer = new CacheManager(dir, {});
      writer.loadCache();
      const cache = writer.loadCache();
      cache.capability_column_fill = state;
      writer.saveCache();
      expect(new CacheManager(dir).loadCache().capability_column_fill).toEqual(state);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
