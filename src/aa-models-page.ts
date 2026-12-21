// src/aa-models-page.ts
// Pure parser for the Artificial Analysis models leaderboard page (no I/O, no
// clock). The page is a Next.js RSC payload; callers hand it over AFTER
// `html.replace(/\\"/g, '"')`, the contract scan() applies to the AA pages. The
// capability columns are built from these records by `buildCapabilityProfiles`
// (src/capability-columns.ts).
// A name that itself contained an escaped quote leaves a stray backslash after
// that replace, so the record's JSON desyncs; such a record fails closed (it
// is dropped, its neighbours are unaffected).
//
// Why this exists (docs/plans/2026-12-21-capability-columns-from-models-page.md):
// the GDPval page lost the capability fields, while this page carries them per
// effort variant as `scores` keyed by evaluation id, next to a catalog that
// says what each evaluation measures.
//
// Every extraction fails closed: a truncated or unparsable object is skipped,
// nothing throws.

import { isRecord } from './utils.ts';

export interface ModelsPageRecord {
  id: string;
  slug: string;
  name: string;
  suffix: string | null;
  deprecated: boolean;
  intelligenceIndex: number | null;
  omniscience: number | null;
  /** Finite scores only; null/absent values are dropped, a 0 is kept as 0. */
  scores: Record<string, number>;
}

export interface EvaluationInfo {
  id: string;
  name: string;
  deprecated: boolean;
  attributes: string[];
  knowledge: string[];
  skills: string[];
}

const RECORD_MARKER = /\{"id":"[0-9a-f-]{36}","release":\{/g;
const EVALUATION_MARKER =
  /\{"name":"(?:[^"\\]|\\.)*","shortName":"(?:[^"\\]|\\.)*","href":"\/evaluations\//g;

interface ParsedObject {
  value: unknown;
  end: number;
}

/**
 * Parses the JSON object that starts at `start` (a `{`). The brace scan
 * respects JSON strings and their escapes, so braces and backslashes inside a
 * string do not end the object early. Returns null for a truncated or
 * unparsable object.
 */
function readJsonObject(text: string, start: number): ParsedObject | null {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try {
          return { value: JSON.parse(text.slice(start, i + 1)), end: i + 1 };
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

const finiteOrNull = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;

const stringList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

function toRecord(o: Record<string, unknown>): ModelsPageRecord | null {
  const release = o.release;
  if (typeof o.id !== 'string' || !isRecord(release)) return null;
  if (typeof release.slug !== 'string' || release.slug === '') return null;
  // Prototype-free: an absent evaluation id must read undefined, never an
  // inherited member such as `toString`.
  const scores = Object.create(null) as Record<string, number>;
  if (isRecord(o.scores)) {
    for (const [evaluationId, value] of Object.entries(o.scores)) {
      const n = finiteOrNull(value);
      // JSON.parse yields "__proto__" as an own key; it is no evaluation id.
      if (n !== null && evaluationId !== '__proto__') scores[evaluationId] = n;
    }
  }
  return {
    id: o.id,
    slug: release.slug,
    name: typeof o.name === 'string' ? o.name : '',
    suffix: typeof o.suffix === 'string' ? o.suffix : null,
    deprecated: o.deprecated === true,
    intelligenceIndex: finiteOrNull(o.intelligenceIndex),
    omniscience: finiteOrNull(o.omniscience),
    scores,
  };
}

/** Every model record on the page, deduped by id (first wins). */
export function extractModelsPageRecords(html: string): ModelsPageRecord[] {
  const byId = new Map<string, ModelsPageRecord>();
  for (const marker of html.matchAll(RECORD_MARKER)) {
    const parsed = readJsonObject(html, marker.index);
    if (!parsed || !isRecord(parsed.value)) continue;
    const record = toRecord(parsed.value);
    if (record && !byId.has(record.id)) byId.set(record.id, record);
  }
  return [...byId.values()];
}

/** The evaluation catalog keyed by evaluation id (first occurrence wins). */
export function extractEvaluationCatalog(html: string): Record<string, EvaluationInfo> {
  const catalog = Object.create(null) as Record<string, EvaluationInfo>;
  for (const marker of html.matchAll(EVALUATION_MARKER)) {
    const parsed = readJsonObject(html, marker.index);
    if (!parsed || !isRecord(parsed.value)) continue;
    const o = parsed.value;
    if (typeof o.href !== 'string' || typeof o.name !== 'string') continue;
    const id = o.href.slice(o.href.lastIndexOf('/') + 1);
    if (id === '' || id === '__proto__' || Object.hasOwn(catalog, id)) continue;
    catalog[id] = {
      id,
      name: o.name,
      deprecated: o.deprecated === true,
      attributes: stringList(o.attributes),
      knowledge: stringList(o.knowledge),
      skills: stringList(o.skills),
    };
  }
  return catalog;
}
