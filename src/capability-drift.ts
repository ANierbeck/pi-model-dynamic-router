// src/capability-drift.ts
// Per-column drift alarm for the capability columns
// (docs/plans/2026-12-21-capability-columns-from-models-page.md, solution 4).
//
// Incident class: the briefcase/coding/reasoning columns went dead twice
// (2026-10-04, 2026-12-21) without anyone noticing. The score-store
// retention (src/score-store-diff.ts) treats an empty scrape as partial and
// keeps the stored values, so a dead column froze silently. This module
// turns "a column stopped being filled" into persisted state plus a warning.
// Pure: no I/O, no clock — the caller passes `nowIso`.

import { CAPABILITY_COLUMNS, type Cache, type CapabilityColumn } from './types.ts';

/** A column drops to stale below this share of the last good profile count. */
const STALE_BELOW_SHARE = 0.5;

/** Consecutive stale scrapes that still deliver values before the baseline resets. */
const REBASELINE_AFTER_STALE_SCRAPES = 3;

/** What one capability column received from the scrapes. */
export interface ColumnFill {
  /** Profiles of the LAST GOOD scrape that carried the column. */
  count: number;
  /** When the column was last filled well; null when it never was. */
  last_good_at: string | null;
  /** The latest scrape did not fill the column (rows keep their stored value). */
  stale: boolean;
  /**
   * Consecutive stale scrapes that still delivered some values. Absent in
   * state persisted before the counter existed (read as 0).
   */
  stale_scrapes?: number;
}
export type CapabilityColumnFill = Record<CapabilityColumn, ColumnFill>;

/**
 * Compares the profiles of THIS scrape with the state of the last good one.
 * A column is stale when this scrape gave it no value, or fewer than half of
 * the last good count; a stale column keeps its count and date. A column that
 * keeps delivering some values but stays stale for three scrapes in a row has
 * really shrunk (not drifted): its baseline resets to what arrives, announced
 * once in `notices`. A column that delivers nothing never resets. The state is
 * returned, never mutated.
 */
export function assessCapabilityColumns(
  scraped: NonNullable<Cache['capability_profiles']>,
  previous: CapabilityColumnFill | undefined,
  nowIso: string
): { next: CapabilityColumnFill; warnings: string[]; notices: string[] } {
  const profiles = Object.values(scraped);
  const warnings: string[] = [];
  const notices: string[] = [];
  const entries = CAPABILITY_COLUMNS.map((column): [CapabilityColumn, ColumnFill] => {
    const n = profiles.filter((p) => typeof p?.[column] === 'number').length;
    const before = previous?.[column];
    const beforeCount = before?.count ?? 0;
    const lastGood = before?.last_good_at ?? null;
    if (n === 0 || (beforeCount > 0 && n < beforeCount * STALE_BELOW_SHARE)) {
      const staleScrapes = n === 0 ? 0 : (before?.stale_scrapes ?? 0) + 1;
      if (staleScrapes >= REBASELINE_AFTER_STALE_SCRAPES) {
        notices.push(
          `[scan] Capability column "${column}" stayed below half of its baseline for ${staleScrapes} scrapes in a row: the baseline was reset from ${beforeCount} to ${n} profile(s)`
        );
        return [column, { count: n, last_good_at: nowIso, stale: false, stale_scrapes: 0 }];
      }
      warnings.push(
        `[scan] Capability column "${column}" is stale: ${n} profile(s) carry it, ${beforeCount} did at the last good scrape (${lastGood ?? 'never filled'}). Profiles that lack it keep their stored value and are not updated - check the models page (leaderboard_models_url) and the evaluation catalog rules`
      );
      return [
        column,
        { count: beforeCount, last_good_at: lastGood, stale: true, stale_scrapes: staleScrapes },
      ];
    }
    return [column, { count: n, last_good_at: nowIso, stale: false, stale_scrapes: 0 }];
  });
  return { next: Object.fromEntries(entries) as CapabilityColumnFill, warnings, notices };
}

/**
 * Retention works per ROW: a scraped profile replaces the stored one of its
 * slug whole, so a stale column's stored value would vanish from every slug the
 * page still delivers. For each stale column this copies the stored value into
 * the scraped profiles that lack it (own properties only). `scraped` must be
 * the profiles `assessCapabilityColumns` judged: they are returned as copies,
 * so the assessor keeps seeing the scraped values alone.
 */
export function carryOverStaleColumns(
  scraped: NonNullable<Cache['capability_profiles']>,
  fill: CapabilityColumnFill,
  stored: Cache['capability_profiles']
): NonNullable<Cache['capability_profiles']> {
  const staleColumns = CAPABILITY_COLUMNS.filter((column) => fill[column].stale);
  if (!stored || staleColumns.length === 0) return scraped;
  return Object.fromEntries(
    Object.entries(scraped).map(([slug, profile]) => {
      const old = Object.hasOwn(stored, slug) ? stored[slug] : undefined;
      const carried = { ...profile };
      for (const column of staleColumns) {
        const value = old && Object.hasOwn(old, column) ? old[column] : undefined;
        if (typeof carried[column] !== 'number' && typeof value === 'number')
          carried[column] = value;
      }
      return [slug, carried];
    })
  );
}

/**
 * The /router status line for the persisted state: `ok (<count> profiles,
 * <date>)` or `STALE since <date | never filled>` per column. Null while no
 * scrape has recorded a state; a column entry a hand-edited cache damaged is
 * left out instead of throwing.
 */
export function formatCapabilityColumnFill(fill: CapabilityColumnFill | undefined): string | null {
  if (!fill || typeof fill !== 'object') return null;
  const parts = CAPABILITY_COLUMNS.flatMap((column) => {
    const entry: Partial<ColumnFill> | undefined = fill[column];
    if (!entry || typeof entry !== 'object') return [];
    const date = typeof entry.last_good_at === 'string' ? entry.last_good_at.slice(0, 10) : null;
    return [
      entry.stale
        ? `${column} STALE since ${date ?? 'never filled'}`
        : `${column} ok (${entry.count ?? 0} profiles, ${date ?? 'unknown date'})`,
    ];
  });
  return parts.length ? `Capability columns: ${parts.join(', ')}` : null;
}
