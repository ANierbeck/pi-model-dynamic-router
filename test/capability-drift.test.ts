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
const fill = (count: number, at: string | null, stale = false, staleScrapes = 0) => ({
  count,
  last_good_at: at,
  stale,
  stale_scrapes: staleScrapes,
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
    expect(next.coding).toEqual(fill(100, T0, true, 1));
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

describe('assessCapabilityColumns: a real shrink re-baselines after 3 stale scrapes', () => {
  /** 40 profiles carry coding where the baseline was 100: n > 0, below half. */
  const shrunk = (): Record<string, Record<string, number>> => {
    const scraped = profiles(100, ['briefcase', 'reasoning']);
    for (let i = 0; i < 40; i++) (scraped[`slug-${i}`] as Record<string, number>).coding = 1;
    return scraped;
  };
  const runs = (n: number, scraped: ReturnType<typeof shrunk>, start = previous()) => {
    let state = start;
    const all: ReturnType<typeof assessCapabilityColumns>[] = [];
    for (let i = 0; i < n; i++) {
      const result = assessCapabilityColumns(scraped, state, T1);
      all.push(result);
      state = result.next;
    }
    return all;
  };

  it('counts consecutive stale scrapes and keeps warning until the third one', () => {
    const [first, second] = runs(2, shrunk());
    expect(first?.next.coding).toEqual(fill(100, T0, true, 1));
    expect(second?.next.coding).toEqual(fill(100, T0, true, 2));
    expect(first?.warnings).toHaveLength(1);
    expect(second?.warnings).toHaveLength(1);
    expect(first?.notices).toEqual([]);
  });

  it('the third stale scrape resets the baseline to what arrives and says so once, without a warning', () => {
    const third = runs(3, shrunk())[2];
    expect(third?.next.coding).toEqual(fill(40, T1));
    expect(third?.warnings).toEqual([]);
    expect(third?.notices).toHaveLength(1);
    expect(third?.notices[0]).toContain('coding');
    expect(third?.notices[0]).toContain('baseline');
    expect(third?.notices[0]).toContain('40');
  });

  it('after the reset the same shrunken scrape is simply fine', () => {
    const fourth = runs(4, shrunk())[3];
    expect(fourth?.next.coding).toEqual(fill(40, T1));
    expect(fourth?.warnings).toEqual([]);
    expect(fourth?.notices).toEqual([]);
  });

  it('a column that stays EMPTY never re-baselines, however long it lasts', () => {
    let state = previous();
    for (let i = 0; i < 6; i++) {
      const result = assessCapabilityColumns({}, state, T1);
      expect(result.next.coding).toEqual(fill(100, T0, true));
      expect(result.notices).toEqual([]);
      state = result.next;
    }
  });

  it('an empty scrape between shrunken ones restarts the count', () => {
    const [a, b] = runs(2, shrunk());
    const empty = assessCapabilityColumns({}, b?.next, T1);
    expect(a?.next.coding.stale_scrapes).toBe(1);
    expect(empty.next.coding.stale_scrapes).toBe(0);
    const again = assessCapabilityColumns(shrunk(), empty.next, T1);
    expect(again.next.coding).toEqual(fill(100, T0, true, 1));
  });

  it('a recovered column resets the counter', () => {
    const [first] = runs(1, shrunk());
    const recovered = assessCapabilityColumns(profiles(100, ALL), first?.next, T1);
    expect(recovered.next.coding).toEqual(fill(100, T1));
  });

  it('state persisted before the counter existed counts as zero', () => {
    const legacy = {
      briefcase: { count: 100, last_good_at: T0, stale: false },
      coding: { count: 100, last_good_at: T0, stale: true },
      reasoning: { count: 100, last_good_at: T0, stale: false },
    } as CapabilityColumnFill;
    const { next } = assessCapabilityColumns(shrunk(), legacy, T1);
    expect(next.coding).toEqual(fill(100, T0, true, 1));
  });
});

describe('capability_column_fill persistence', () => {
  it('survives a restart through the scan cache file (characterization: it is a plain cache key)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-drift-'));
    try {
      const state = previous({ coding: fill(0, null, true) });
      const writer = new CacheManager(dir, {});
      const cache = writer.loadCache();
      cache.capability_column_fill = state;
      writer.saveCache();
      expect(new CacheManager(dir).loadCache().capability_column_fill).toEqual(state);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
