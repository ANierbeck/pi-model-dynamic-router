// src/effort-level.ts
// Shared parser for the effort (thinking) level named in a benchmark variant
// text: a GDPval display-name parenthesis or the models page `suffix`.
// Pure: no I/O, no clock. See docs/adr/0038-effort-level-as-scoring-dimension.md
// and docs/plans/2026-12-21-effort-aware-benchmark.md, step (a).

export type EffortLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

// A Map, not an object literal: `constructor` or `__proto__` must not resolve
// to an inherited property.
const LEVEL_TOKENS: ReadonlyMap<string, EffortLevel> = new Map([
  ['minimal', 'minimal'],
  ['low', 'low'],
  ['medium', 'medium'],
  ['high', 'high'],
  ['xhigh', 'xhigh'],
  ['max', 'max'],
  ['non-reasoning', 'off'],
]);

/** Returns the level a variant text names, or null when it names none. */
export function parseEffortLevel(variant: string | null | undefined): EffortLevel | null {
  if (!variant) return null;
  for (const raw of variant.split(',')) {
    const level = LEVEL_TOKENS.get(raw.trim().toLowerCase());
    if (level) return level;
  }
  return null;
}

/**
 * The level a display name's TRAILING parenthesis names ("X (Max, Default
 * Fallback)"), or null. Only the last group counts: "X (high) Preview" and
 * "X (Beta)" name no level.
 */
export function levelOfDisplayName(displayName: string): EffortLevel | null {
  const m = /\(([^()]*)\)\s*$/.exec(displayName);
  return m ? parseEffortLevel(m[1]) : null;
}

/** The key of one level entry in the level stores (ADR-0039). */
export function effortKey(slug: string, level: EffortLevel): string {
  return `${slug}@${level}`;
}

/** Every level, lowest first. Matches pi-ai's ModelThinkingLevel. */
export const EFFORT_LEVELS: readonly EffortLevel[] = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

/**
 * The measured level a lookup at `wanted` uses: `wanted` itself, else the
 * nearest LOWER measured level, else the nearest higher one. Lower first: the
 * value must never overstate what the model delivers at the requested level.
 * `off` is a different mode (a Non-reasoning row), not the bottom grade: it
 * answers for `off` alone, and a lookup at `off` falls to the other levels
 * only when nothing else is there, never the other way round.
 */
export function nearestMeasuredLevel(
  measured: ReadonlySet<EffortLevel>,
  wanted: EffortLevel
): EffortLevel | null {
  if (wanted === 'off' && measured.has('off')) return 'off';
  const at = EFFORT_LEVELS.indexOf(wanted);
  // index 0 is `off`: a lookup with reasoning on never reads the off row
  for (let i = at; i >= 1; i--) if (measured.has(EFFORT_LEVELS[i])) return EFFORT_LEVELS[i];
  for (let i = Math.max(at + 1, 1); i < EFFORT_LEVELS.length; i++)
    if (measured.has(EFFORT_LEVELS[i])) return EFFORT_LEVELS[i];
  return null;
}

/**
 * The value of `slug` at `wanted` from a level store (`slug@level` keys), or
 * null when the slug has no entry carrying a value. `value` reads the number
 * out of an entry (undefined: the entry does not carry it).
 */
export function valueAtLevel<V>(
  table: Readonly<Record<string, V>>,
  slug: string,
  wanted: EffortLevel,
  value: (entry: V) => number | undefined
): number | null {
  const measured = new Map<EffortLevel, number>();
  for (const level of EFFORT_LEVELS) {
    const key = effortKey(slug, level);
    if (!Object.hasOwn(table, key)) continue;
    const v = value(table[key]);
    if (typeof v === 'number' && Number.isFinite(v)) measured.set(level, v);
  }
  const use = nearestMeasuredLevel(new Set(measured.keys()), wanted);
  return use === null ? null : (measured.get(use) ?? null);
}
