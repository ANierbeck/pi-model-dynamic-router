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

/** The three scan-cache stores one AA scrape writes. */
export const SCORE_STORES = ['gdpval_scores', 'capability_profiles', 'gdpval_provenance'] as const;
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
  const storedKeys = Object.keys(prev);
  const scrapedKeys = Object.keys(scraped);
  const nowIso = now.toISOString();
  // An empty scrape carries no information about what exists: partial.
  const partial =
    scrapedKeys.length === 0 ||
    (storedKeys.length > 0 && scrapedKeys.length < storedKeys.length * policy.shrinkRatio);

  const next: Record<string, T> = { ...prev };
  const seen: LastSeen = { ...(lastSeen ?? {}) };
  let added = 0;
  let changed = 0;
  for (const key of scrapedKeys) {
    if (!(key in prev)) added++;
    else if (!isDeepStrictEqual(prev[key], scraped[key])) changed++;
    next[key] = scraped[key];
    seen[key] = { at: nowIso, absent: 0 };
  }

  let missing = 0;
  let dropped = 0;
  for (const key of storedKeys) {
    if (key in scraped) continue;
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

/** One /router status line for the last scrape's diff. */
export function formatScrapeSummary(s: ScrapeSummary): string {
  const when = s.at.slice(0, 16).replace('T', ' ');
  const parts = SCORE_STORES.flatMap((name) => {
    const st = s.stores[name];
    if (!st) return [];
    const counts = `+${st.added} ~${st.changed}, ${st.missing} missing, ${st.dropped} dropped`;
    const flag = st.partial ? ' (partial: stored rows kept)' : '';
    return [`${name} ${st.stored} -> ${st.scraped} scraped (${counts})${flag}`];
  });
  return `last AA scrape ${when}Z: ${parts.join('; ') || 'no rows'}`;
}
