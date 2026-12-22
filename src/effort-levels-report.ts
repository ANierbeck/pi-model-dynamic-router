// src/effort-levels-report.ts
// The `/router levels [filter]` reply: the per-effort-level values AA measured
// for a model (ADR-0038, ADR-0039; plan decision 3). Pure over the cache.

import { CAPABILITY_COLUMNS } from './types.ts';
import { EFFORT_LEVELS } from './effort-level.ts';
import type { EffortLevel } from './effort-level.ts';
import type { Cache } from './types.ts';

type Series = Map<EffortLevel, number>;

/** `slug@level` -> slug and level, or null for a key that is not one. */
function splitKey(key: string): { slug: string; level: EffortLevel } | null {
  const at = key.lastIndexOf('@');
  if (at <= 0) return null;
  const level = EFFORT_LEVELS.find((l) => l === key.slice(at + 1));
  return level ? { slug: key.slice(0, at), level } : null;
}

function add(
  rows: Map<string, Map<string, Series>>,
  slug: string,
  label: string,
  level: EffortLevel,
  v: unknown
): void {
  if (typeof v !== 'number' || !Number.isFinite(v)) return;
  const bySeries = rows.get(slug) ?? new Map<string, Series>();
  const series = bySeries.get(label) ?? new Map<EffortLevel, number>();
  series.set(level, v);
  bySeries.set(label, series);
  rows.set(slug, bySeries);
}

/**
 * One block per slug: the GDPval Elo and every capability column per level,
 * lowest level first. Without a filter only slugs with two or more levels in
 * some series are listed (the point of the report is the spread); a filter
 * matches by substring and shows single-level slugs too.
 */
export function formatEffortLevels(
  cache: Pick<Cache, 'gdpval_levels' | 'capability_levels'>,
  filter: string,
  limit = 15
): string {
  const rows = new Map<string, Map<string, Series>>();
  for (const [key, v] of Object.entries(cache.gdpval_levels ?? {})) {
    const k = splitKey(key);
    if (k) add(rows, k.slug, 'gdpval', k.level, v);
  }
  for (const [key, profile] of Object.entries(cache.capability_levels ?? {})) {
    const k = splitKey(key);
    if (!k || typeof profile !== 'object' || profile === null) continue;
    for (const column of CAPABILITY_COLUMNS) {
      add(rows, k.slug, column, k.level, (profile as Record<string, unknown>)[column]);
    }
  }
  if (rows.size === 0) return 'No effort-level data in the cache yet (run /router scan).';

  const needle = filter.trim().toLowerCase();
  const labels = ['gdpval', ...CAPABILITY_COLUMNS];
  const shown = [...rows.entries()]
    .filter(([slug, series]) =>
      needle ? slug.toLowerCase().includes(needle) : [...series.values()].some((s) => s.size >= 2)
    )
    .sort(([a], [b]) => a.localeCompare(b));
  if (shown.length === 0) {
    return needle
      ? `No slug matches "${filter.trim()}" in the effort-level data.`
      : 'No slug carries two or more effort levels.';
  }

  const lines = [
    `Effort levels per AA slug (${shown.length}${needle ? ` matching "${filter.trim()}"` : ''}):`,
  ];
  for (const [slug, series] of shown.slice(0, limit)) {
    lines.push(slug);
    for (const label of labels) {
      const s = series.get(label);
      if (!s) continue;
      const values = EFFORT_LEVELS.filter((l) => s.has(l)).map(
        (l) => `${l} ${Math.round(s.get(l)!)}`
      );
      lines.push(`  ${label.padEnd(10)}${values.join(' · ')}`);
    }
  }
  if (shown.length > limit)
    lines.push(`… +${shown.length - limit} more (narrow with /router levels <text>)`);
  return lines.join('\n');
}
