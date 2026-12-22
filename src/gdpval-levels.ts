// src/gdpval-levels.ts
// GDPval Elo per effort level, from the models leaderboard page
// (docs/adr/0039-effort-levels-in-separate-stores.md; plan step b). Pure.
// The GDPval page's own rows are read by extractGdpvalRows; this fills the
// `slug@level` keys that join missed.

import type { ModelsPageRecord } from './aa-models-page.ts';
import { effortKey, parseEffortLevel } from './effort-level.ts';

const GDPVAL_EVALUATION = 'gdpval-aa-normalized';

/**
 * `slug@level` -> Elo for every non-deprecated record that names a level and
 * carries a finite GDPval value (negative Elo included, as in the plain
 * store). The higher value wins when two records name one slug and level (the rule
 * buildCapabilityLevels applies per column).
 */
export function gdpvalLevelsFromRecords(records: ModelsPageRecord[]): Record<string, number> {
  const levels: Record<string, number> = {};
  for (const record of records) {
    if (record.deprecated) continue;
    const level = parseEffortLevel(record.suffix);
    if (!level) continue;
    const elo = Object.hasOwn(record.scores, GDPVAL_EVALUATION)
      ? record.scores[GDPVAL_EVALUATION]
      : undefined;
    if (typeof elo !== 'number' || !Number.isFinite(elo)) continue;
    const key = effortKey(record.slug, level);
    if (!Object.hasOwn(levels, key) || elo > levels[key]) levels[key] = elo;
  }
  return levels;
}
