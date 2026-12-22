// src/capability-columns.ts
// Pure builder for the capability columns (briefcase, coding, reasoning) from
// the Artificial Analysis models-page records and the evaluation catalog
// (docs/plans/2026-12-21-capability-columns-from-models-page.md, T2). No I/O.
//
// The columns are defined over EVALUATION ids and catalog attributes, never
// over model names (ADR-0025 B: the ids annotate benchmarks, not models):
//  - briefcase: the Elo score of `aa-briefcase`, as is.
//  - reasoning: the mean of the Intelligence Index, the Omniscience index (both
//    top-level record fields) and `hle-diamond` (a 0-1 fraction, scaled to
//    0-100) - all three or no value (owner decision 2026-10-31).
//  - coding: a catalog RULE - the best score over the evaluations that are not
//    deprecated, count towards the Intelligence Index and cover coding
//    knowledge. A successor benchmark joins when AA tags it that way, a retired
//    one leaves on its own. There is deliberately no fallback to named ids: an
//    unusable catalog yields an empty column, which the drift alarm reports.
//
// A 0 score means "not measured" (41 of 189 terminalbench-4-1 records) and is
// ignored; an absent column value is the signal, never 0. The persisted profile
// stays level-independent: per slug, each column takes its highest value over
// the slug's effort variants.

import type { EvaluationInfo, ModelsPageRecord } from './aa-models-page.ts';
import { effortKey, parseEffortLevel } from './effort-level.ts';
import type { Cache } from './types.ts';

type CapabilityProfiles = NonNullable<Cache['capability_profiles']>;
type Column = 'briefcase' | 'coding' | 'reasoning';
type ColumnValues = Partial<Record<Column, number>>;

const BRIEFCASE_EVALUATION = 'aa-briefcase';
const REASONING_FRACTION_EVALUATION = 'hle-diamond';
const CODING_ATTRIBUTE = 'intelligence-index';
const CODING_KNOWLEDGE = 'coding';

// Round to 2 decimals: these values cross the cache JSON boundary and are
// compared in tests (3000 * 0.55 is 1650.0000000000002 in IEEE754).
const round2 = (n: number): number => Math.round(n * 100) / 100;

function codingEvaluationIds(catalog: Record<string, EvaluationInfo>): string[] {
  return Object.values(catalog)
    .filter(
      (e) =>
        !e.deprecated &&
        e.attributes.includes(CODING_ATTRIBUTE) &&
        e.knowledge.includes(CODING_KNOWLEDGE)
    )
    .map((e) => e.id);
}

// An own score only: the parser returns prototype-free maps, but the record type
// is a plain Record, where `scores['toString']` would be an inherited function.
const scoreOf = (record: ModelsPageRecord, evaluationId: string): number | undefined =>
  Object.hasOwn(record.scores, evaluationId) ? record.scores[evaluationId] : undefined;

function columnsOf(record: ModelsPageRecord, codingIds: string[]): ColumnValues {
  const values: ColumnValues = {};

  const briefcase = scoreOf(record, BRIEFCASE_EVALUATION);
  if (briefcase !== undefined && briefcase > 0) values.briefcase = briefcase;

  // Unlike briefcase and coding, 0 is a legitimate value for these three inputs
  // and is accepted on purpose (measured 2026-12-21: 105/164/184 records carry
  // the index/omniscience/hle-diamond, none is 0; omniscience is negative for 60
  // records), so there is no `> 0` check here.
  const hleDiamond = scoreOf(record, REASONING_FRACTION_EVALUATION);
  if (
    record.intelligenceIndex !== null &&
    record.omniscience !== null &&
    hleDiamond !== undefined
  ) {
    values.reasoning = round2(
      (record.intelligenceIndex + record.omniscience + 100 * hleDiamond) / 3
    );
  }

  let best = 0;
  for (const id of codingIds) best = Math.max(best, scoreOf(record, id) ?? 0);
  if (best > 0) values.coding = round2(3000 * best);

  return values;
}

/** Folds `records` into per-key column maxima; `keyOf` returns null to skip a record. */
function accumulate(
  records: ModelsPageRecord[],
  catalog: Record<string, EvaluationInfo>,
  keyOf: (record: ModelsPageRecord) => string | null
): CapabilityProfiles {
  const codingIds = codingEvaluationIds(catalog);
  // A Map, never a plain object: the slug comes from a scraped page, and
  // `profiles['__proto__']` / `['constructor']` on `{}` resolve to inherited
  // objects that the column writes would then mutate process-wide.
  const byKey = new Map<string, ColumnValues>();
  for (const record of records) {
    if (record.deprecated) continue;
    const key = keyOf(record);
    // `__proto__` cannot be an own key of a plain object; skip it entirely.
    if (key === null || key === '__proto__') continue;
    const values = columnsOf(record, codingIds);
    const entries = Object.entries(values) as [Column, number][];
    if (entries.length === 0) continue;
    let profile = byKey.get(key);
    if (profile === undefined) {
      profile = {};
      byKey.set(key, profile);
    }
    for (const [column, value] of entries) {
      const current = profile[column];
      if (current === undefined || value > current) profile[column] = value;
    }
  }
  const profiles: CapabilityProfiles = {};
  for (const [key, profile] of byKey) profiles[key] = profile;
  return profiles;
}

/** Per slug: each column's highest value over the slug's effort variants. */
export function buildCapabilityProfiles(
  records: ModelsPageRecord[],
  catalog: Record<string, EvaluationInfo>
): CapabilityProfiles {
  return accumulate(records, catalog, (record) => record.slug);
}

/**
 * Per effort variant, keyed `slug@level` (ADR-0039): the same column rules as
 * the plain profiles, without the maximum over levels. A record that names no
 * level has no entry; two records of one level keep the higher value per
 * column.
 */
export function buildCapabilityLevels(
  records: ModelsPageRecord[],
  catalog: Record<string, EvaluationInfo>
): CapabilityProfiles {
  return accumulate(records, catalog, (record) => {
    const level = parseEffortLevel(record.suffix);
    return level ? effortKey(record.slug, level) : null;
  });
}
