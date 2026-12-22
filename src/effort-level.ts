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
