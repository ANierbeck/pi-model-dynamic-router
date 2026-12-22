// src/score-store-diff.ts
// Applies an Artificial Analysis scrape to a stored score map as a DIFF
// instead of a replacement (docs/plans/2026-12-21-score-store-retention.md).
//
// Incident 2026-12-21: a forced /router scan met a payload the extractor
// could read only 46 rows from and replaced gdpval_scores (337 -> 80),
// capability_profiles and gdpval_provenance with it; a model lost its score
// and left every group it had been a candidate of. The rules here:
//   - added and changed rows apply at once (fresh data wins),
//   - a row the scrape does not contain is KEPT and its absence counted; it
//     is dropped only after the retention window AND enough non-partial
//     scrapes (rows a source really dropped still age out — the reason the
//     stores were replaced before, Sourcery PR #66/#69),
//   - a scrape below the shrink ratio of the stored rows is PARTIAL: nothing
//     is dropped and no absence counter advances.
// Pure: no I/O, no clock — the caller passes `now`.

import { isDeepStrictEqual } from 'node:util';

/** The scan-cache stores one AA scrape writes. */
export const SCORE_STORES = [
  'gdpval_scores',
  'capability_profiles',
  'gdpval_provenance',
  'gdpval_unjoined',
  'gdpval_levels',
  'capability_levels',
] as const;
export type ScoreStoreName = (typeof SCORE_STORES)[number];

export interface ScoreRetentionPolicy {
  /** Days a row must have been absent before it may be dropped. */
  readonly retentionDays: number;
  /** Non-partial scrapes a row must have been absent from before it may be dropped. */
  readonly minAbsentScrapes: number;
  /** A scrape with fewer than this share of the stored rows is partial. */
  readonly shrinkRatio: number;
}

/**
 * Owner decision 2026-12-21 (plan decisions 1-2, recommended values): 30
 * days (the scan-cache lifetime) and 3 scrapes; 50 % is the ratio scan
 * sanity check 3 already uses for the model count.
 */
export const DEFAULT_SCORE_RETENTION: ScoreRetentionPolicy = {
  retentionDays: 30,
  minAbsentScrapes: 3,
  shrinkRatio: 0.5,
};

/** When a row was last contained in a scrape, and how many non-partial scrapes missed it since. */
export interface LastSeenEntry {
  at: string;
  absent: number;
}
export type LastSeen = Record<string, LastSeenEntry>;

export interface StoreScrapeSummary {
  stored: number;
  scraped: number;
  added: number;
  changed: number;
  missing: number;
  dropped: number;
  partial: boolean;
}

/** The last scrape's diff, persisted for /router status. */
export interface ScrapeSummary {
  at: string;
  stores: Partial<Record<ScoreStoreName, StoreScrapeSummary>>;
}

export interface ScrapeApplyResult<T> {
  next: Record<string, T>;
  lastSeen: LastSeen;
  summary: StoreScrapeSummary;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function applyScrape<T>(
  previous: Record<string, T> | undefined,
  scraped: Record<string, T>,
  lastSeen: LastSeen | undefined,
  now: Date,
  policy: ScoreRetentionPolicy = DEFAULT_SCORE_RETENTION
): ScrapeApplyResult<T> {
  const prev = previous ?? {};
  const has = (o: object, k: string): boolean => Object.hasOwn(o, k);
  const storedKeys = Object.keys(prev);
  const scrapedKeys = Object.keys(scraped);
  const nowIso = now.toISOString();
  // A record hand-edited into nonsense must not make a row immortal (NaN
  // comparisons are always false): it counts as no record at all.
  const recordOf = (key: string): LastSeenEntry | undefined => {
    const e = lastSeen?.[key];
    return e &&
      has(lastSeen ?? {}, key) &&
      Number.isFinite(e.absent) &&
      Number.isFinite(Date.parse(e.at))
      ? e
      : undefined;
  };
  // The shrink baseline counts the rows the last COMPLETE scrape delivered:
  // rows without a record (stored before retention, or frozen by a partial
  // scrape) and rows seen at absent 0. Rows that are only being retained
  // (absent >= 1) must not inflate it, or a legitimate key rename would
  // double the store and lock it partial forever.
  const baseline = storedKeys.filter((k) => (recordOf(k)?.absent ?? 0) === 0).length;
  // An empty scrape carries no information about what exists: partial.
  const partial =
    scrapedKeys.length === 0 ||
    (baseline > 0 && scrapedKeys.length < baseline * policy.shrinkRatio);

  const next: Record<string, T> = { ...prev };
  const seen: LastSeen = {};
  for (const key of Object.keys(lastSeen ?? {})) {
    const e = recordOf(key);
    if (e) seen[key] = e;
  }
  let added = 0;
  let changed = 0;
  for (const key of scrapedKeys) {
    if (!has(prev, key)) added++;
    else if (!isDeepStrictEqual(prev[key], scraped[key])) changed++;
    next[key] = scraped[key];
    seen[key] = { at: nowIso, absent: 0 };
  }

  let missing = 0;
  let dropped = 0;
  for (const key of storedKeys) {
    if (has(scraped, key)) continue;
    missing++;
    // A row stored before retention existed has no record: its clock starts now.
    const entry = seen[key] ?? { at: nowIso, absent: 0 };
    if (partial) {
      seen[key] = entry;
      continue;
    }
    const absent = entry.absent + 1;
    const absentMs = now.getTime() - new Date(entry.at).getTime();
    if (absent >= policy.minAbsentScrapes && absentMs >= policy.retentionDays * DAY_MS) {
      delete next[key];
      delete seen[key];
      dropped++;
    } else {
      seen[key] = { at: entry.at, absent };
    }
  }
  // Records of rows no longer stored (dropped elsewhere) are garbage.
  for (const key of Object.keys(seen)) if (!(key in next)) delete seen[key];

  return {
    next,
    lastSeen: seen,
    summary: {
      stored: storedKeys.length,
      scraped: scrapedKeys.length,
      added,
      changed,
      missing,
      dropped,
      partial,
    },
  };
}

/** One /router status line for the last scrape's diff. Tolerates a hand-edited cache. */
export function formatScrapeSummary(s: ScrapeSummary): string {
  const when = typeof s.at === 'string' ? s.at.slice(0, 16).replace('T', ' ') : 'unknown time';
  const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const parts = SCORE_STORES.flatMap((name) => {
    const st = s.stores?.[name];
    if (!st) return [];
    const counts = `+${n(st.added)} ~${n(st.changed)}, ${n(st.missing)} missing, ${n(st.dropped)} dropped`;
    const flag = st.partial === true ? ' (partial: stored rows kept)' : '';
    return [`${name} ${n(st.stored)} -> ${n(st.scraped)} scraped (${counts})${flag}`];
  });
  return `last AA scrape ${when}Z: ${parts.join('; ') || 'no rows'}`;
}

/**
 * Policy for the first scrape under a new SCRAPE_VERSION: the fixed extractor
 * is authoritative, so rows it no longer emits (junk keys, wrong variants)
 * go at once instead of aging out. The shrink guard still applies.
 */
export const VERSION_BUMP_RETENTION: ScoreRetentionPolicy = {
  ...DEFAULT_SCORE_RETENTION,
  retentionDays: 0,
  minAbsentScrapes: 1,
};
