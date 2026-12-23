// src/group-bounds.ts
// One line that says which quality floors and caps a group has, in which form
// (absolute or relative to the pool) — `/router` shows it under the group
// header (docs/adr/0040-group-floors-relative-to-the-pool.md, plan step 7).

import { isCapabilityColumn } from './types.ts';
import type { Group } from './types.ts';

const positive = (n: number | undefined): n is number => typeof n === 'number' && n > 0;

/** `≥ 1630, ≥ 70% of pool best` style parts for one column; empty when nothing is set. */
function parts(
  floor: number | undefined,
  floorPct: number | undefined,
  cap: number | undefined,
  capPct: number | undefined
): string {
  const out: string[] = [];
  if (positive(floor)) out.push(`≥ ${floor}`);
  if (positive(floorPct)) out.push(`≥ ${floorPct}% of pool best`);
  if (positive(cap)) out.push(`≤ ${cap}`);
  if (positive(capPct)) out.push(`≤ ${capPct}% of pool best`);
  return out.join(', ');
}

/** The group's floors and caps as one line, or null when it has none that take effect. */
export function describeGroupBounds(g: Group): string | null {
  const gdp = parts(g.min_gdpval, g.min_gdpval_pct, g.max_gdpval, g.max_gdpval_pct);
  // min_score / min_score_pct read the score_by column; on a gdpval-ranked group they do nothing
  const column = isCapabilityColumn(g.score_by) ? g.score_by : null;
  const score = column ? parts(g.min_score, g.min_score_pct, undefined, undefined) : '';
  const lines = [gdp && `GDPval ${gdp}`, column && score && `${column} ${score}`].filter(Boolean);
  return lines.length ? lines.join(' · ') : null;
}

/** The `tiered` method label of the `/router` header: the floor that is on. */
export function tieredLabel(g: Group): string {
  if (!positive(g.min_gdpval) && positive(g.min_gdpval_pct)) return `tiered ≥${g.min_gdpval_pct}%`;
  return g.min_gdpval != null ? `tiered ≥${g.min_gdpval}` : `tiered ≥${g.min_gdpval_pct ?? 0}%`;
}
