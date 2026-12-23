// test/capability-columns.test.ts
// Pins the pure capability-profile builder
// (docs/plans/2026-12-21-capability-columns-from-models-page.md, T2): the
// briefcase, coding and reasoning columns computed from models-page records
// and the evaluation catalog, one profile per slug, best effort variant wins.
// The fixture is the trimmed real page of 2026-12-21 (see aa-models-page.test).

import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { extractEvaluationCatalog, extractModelsPageRecords } from '../src/aa-models-page.js';
import type { EvaluationInfo, ModelsPageRecord } from '../src/aa-models-page.js';
import { buildCapabilityProfiles } from '../src/capability-columns.js';

const PAGE = fs
  .readFileSync(path.join(import.meta.dirname, 'fixtures', 'aa-models-page-2026-12-21.txt'), 'utf8')
  .replace(/\\"/g, '"');
const records = extractModelsPageRecords(PAGE);
const catalog = extractEvaluationCatalog(PAGE);
const bySlug = (slug: string): ModelsPageRecord[] => records.filter((r) => r.slug === slug);

const round2 = (n: number): number => Math.round(n * 100) / 100;
// Fixture pin of the 2026-12-21 catalog (not a copy of the production rule): the
// three non-deprecated evaluations the page tags as coding for the Intelligence Index.
const CODING_IDS = ['terminalbench-4-1', 'frontiercode-2-0', 'terminal-bench-science'];
const maxOf = (values: number[]): number => Math.max(...values);

/** Expected columns of one fixture record, written out independently of the builder. */
const reasoningOf = (r: ModelsPageRecord): number | null => {
  const hle = r.scores['hle-diamond'];
  if (r.intelligenceIndex === null || r.omniscience === null || hle === undefined) return null;
  return round2((r.intelligenceIndex + r.omniscience + 100 * hle) / 3);
};
const codingOf = (r: ModelsPageRecord, ids: string[] = CODING_IDS): number | null => {
  const measured = ids.map((id) => r.scores[id]).filter((v) => v !== undefined && v > 0);
  return measured.length ? round2(3000 * maxOf(measured)) : null;
};

let nextId = 0;
const rec = (over: Partial<ModelsPageRecord> & { slug: string }): ModelsPageRecord => ({
  id: `synthetic-${nextId++}`,
  name: over.slug,
  suffix: null,
  deprecated: false,
  intelligenceIndex: null,
  omniscience: null,
  scores: {},
  ...over,
});
const evaluation = (id: string, over: Partial<EvaluationInfo> = {}): EvaluationInfo => ({
  id,
  name: id,
  deprecated: false,
  attributes: ['intelligence-index'],
  knowledge: ['coding'],
  skills: [],
  ...over,
});

describe('buildCapabilityProfiles: the fixture', () => {
  const profiles = buildCapabilityProfiles(records, catalog);

  it('Sonnet 5.5: briefcase is the best variant, coding follows the catalog rule, reasoning is present', () => {
    const variants = bySlug('claude-sonnet-5-5');
    expect(variants.length).toBeGreaterThan(1);
    const p = profiles['claude-sonnet-5-5'];
    expect(p.briefcase).toBe(maxOf(variants.map((v) => v.scores['aa-briefcase'])));
    expect(p.coding).toBe(
      maxOf(variants.map((v) => codingOf(v)).filter((v): v is number => v !== null))
    );
    expect(p.reasoning).toBe(
      maxOf(variants.map((v) => reasoningOf(v)).filter((v): v is number => v !== null))
    );
    expect(p.coding).toBeGreaterThan(0);
    expect(p.reasoning).toBeGreaterThan(0);
  });

  it('the catalog rule picks exactly the three non-deprecated coding evaluations of the page', () => {
    // The filter is spelled out here on purpose; CODING_IDS is the pin of the page.
    const picked = Object.values(catalog)
      .filter(
        (e) =>
          !e.deprecated &&
          e.attributes.includes('intelligence-index') &&
          e.knowledge.includes('coding')
      )
      .map((e) => e.id)
      .sort();
    expect(picked).toEqual([...CODING_IDS].sort());
  });

  it('gives the unscored Mistral 5 Flash and Nano a full profile (the headline)', () => {
    for (const slug of ['mistral-5-0-flash', 'mistral-5-0-nano']) {
      const [r] = bySlug(slug);
      expect(profiles[slug], slug).toEqual({
        briefcase: r.scores['aa-briefcase'],
        coding: codingOf(r),
        reasoning: reasoningOf(r),
      });
      expect(profiles[slug].coding).toBeGreaterThan(0);
    }
  });

  it('ignores measured zeros: Granite has briefcase but no coding and (no index) no reasoning', () => {
    const [granite] = bySlug('granite-4-2-3b');
    expect(granite.scores['terminalbench-4-1']).toBe(0);
    expect(profiles['granite-4-2-3b']).toEqual({ briefcase: granite.scores['aa-briefcase'] });
    expect(profiles['granite-4-2-3b']).not.toHaveProperty('coding');
  });

  it('emits one entry per fixture slug and nothing else', () => {
    expect(Object.keys(profiles).sort()).toEqual([...new Set(records.map((r) => r.slug))].sort());
  });
});

describe('buildCapabilityProfiles: columns', () => {
  const cat = { 'coding-a': evaluation('coding-a') };

  it('briefcase is the Elo score as is, only when positive', () => {
    const out = buildCapabilityProfiles(
      [
        rec({ slug: 'ok', scores: { 'aa-briefcase': 1500.5 } }),
        rec({ slug: 'zero', scores: { 'aa-briefcase': 0 } }),
      ],
      cat
    );
    expect(out['ok']).toEqual({ briefcase: 1500.5 });
    expect(out).not.toHaveProperty('zero');
  });

  it('reasoning is the rounded mean of index, omniscience and 100 * hle-diamond', () => {
    const out = buildCapabilityProfiles(
      [
        rec({
          slug: 'm',
          intelligenceIndex: 40,
          omniscience: -10,
          scores: { 'hle-diamond': 0.333 },
        }),
      ],
      cat
    );
    expect(out['m']).toEqual({ reasoning: round2((40 - 10 + 33.3) / 3) });
  });

  it('reasoning needs all three inputs (top-level fields, not scores)', () => {
    const out = buildCapabilityProfiles(
      [
        rec({ slug: 'no-index', omniscience: 5, scores: { 'hle-diamond': 0.3 } }),
        rec({ slug: 'no-omni', intelligenceIndex: 30, scores: { 'hle-diamond': 0.3 } }),
        rec({ slug: 'no-hle', intelligenceIndex: 30, omniscience: 5 }),
        rec({
          slug: 'omni-in-scores',
          intelligenceIndex: 30,
          scores: { 'hle-diamond': 0.3, omniscience: 5 },
        }),
        rec({
          slug: 'full',
          intelligenceIndex: 30,
          omniscience: 5,
          scores: { 'hle-diamond': 0.3 },
        }),
      ],
      cat
    );
    expect(out).toEqual({ full: { reasoning: round2((30 + 5 + 30) / 3) } });
  });

  it('a record missing one reasoning input gets no reasoning but keeps its other columns', () => {
    const out = buildCapabilityProfiles(
      [
        rec({
          slug: 'partial',
          intelligenceIndex: 59.4,
          omniscience: 53.5,
          scores: { 'aa-briefcase': 1610.19, 'coding-a': 0.5 },
        }),
        rec({
          slug: 'full',
          intelligenceIndex: 59.4,
          omniscience: 53.5,
          scores: { 'aa-briefcase': 1610.19, 'coding-a': 0.5, 'hle-diamond': 0.6 },
        }),
      ],
      cat
    );
    expect(out['partial']).toEqual({ briefcase: 1610.19, coding: 1500 });
    expect(out['full']).toEqual({
      briefcase: 1610.19,
      coding: 1500,
      reasoning: round2((59.4 + 53.5 + 60) / 3),
    });
  });

  it('a negative omniscience is data, not absence', () => {
    const out = buildCapabilityProfiles(
      [
        rec({
          slug: 'neg',
          intelligenceIndex: 20,
          omniscience: -8,
          scores: { 'hle-diamond': 0.2 },
        }),
      ],
      cat
    );
    expect(out['neg']).toEqual({ reasoning: 10.67 }); // (20 - 8 + 20) / 3
  });

  it('a measured 0 on all three reasoning inputs is data: reasoning 0, not "no value"', () => {
    const out = buildCapabilityProfiles(
      [
        rec({
          slug: 'zeros',
          intelligenceIndex: 0,
          omniscience: 0,
          scores: { 'hle-diamond': 0 },
        }),
      ],
      cat
    );
    expect(out['zeros']).toEqual({ reasoning: 0 });
  });

  it('coding is 3000 times the best catalog-rule evaluation, rounded to two decimals', () => {
    const out = buildCapabilityProfiles(
      [rec({ slug: 'c', scores: { 'coding-a': 0.55, 'not-coding': 0.9 } })],
      cat
    );
    expect(out['c']).toEqual({ coding: 1650 });
  });

  it('coding follows a successor evaluation the catalog tags the same way, with no code change', () => {
    const withSuccessor = { ...catalog, 'terminalbench-9-9': evaluation('terminalbench-9-9') };
    const [flash] = bySlug('mistral-5-0-flash');
    const higher = rec({ slug: 'mistral-5-0-flash', scores: { 'terminalbench-9-9': 0.9 } });
    const before = buildCapabilityProfiles([flash, higher], catalog)['mistral-5-0-flash'];
    const after = buildCapabilityProfiles([flash, higher], withSuccessor)['mistral-5-0-flash'];
    expect(before.coding).toBe(codingOf(flash));
    expect(after.coding).toBe(2700);
  });

  it('an evaluation the catalog marks deprecated is excluded even with a high score', () => {
    const [flash] = bySlug('mistral-5-0-flash');
    const withOld = rec({ slug: 'mistral-5-0-flash', scores: { scicode: 0.99 } });
    expect(catalog['scicode'].deprecated).toBe(true);
    const out = buildCapabilityProfiles([flash, withOld], catalog);
    expect(out['mistral-5-0-flash'].coding).toBe(codingOf(flash));
    const onlyOld = buildCapabilityProfiles(
      [rec({ slug: 'old', scores: { scicode: 0.99 } })],
      catalog
    );
    expect(onlyOld).toEqual({});
  });

  it('a deprecated evaluation is excluded even when it carries every other coding tag', () => {
    const c = {
      retired: evaluation('retired', { deprecated: true }),
      current: evaluation('current'),
    };
    const out = buildCapabilityProfiles(
      [rec({ slug: 'r', scores: { retired: 0.95, current: 0.1 } })],
      c
    );
    expect(out).toEqual({ r: { coding: 300 } });
  });

  it('an evaluation without the intelligence-index attribute or the coding knowledge is not a coding input', () => {
    const c = {
      a: evaluation('a', { attributes: [] }),
      b: evaluation('b', { knowledge: ['science'] }),
      ok: evaluation('ok'),
    };
    const out = buildCapabilityProfiles(
      [rec({ slug: 's', scores: { a: 0.8, b: 0.8, ok: 0.1 } })],
      c
    );
    expect(out).toEqual({ s: { coding: 300 } });
  });

  it('an empty catalog leaves no coding value and never falls back to named ids', () => {
    const [flash] = bySlug('mistral-5-0-flash');
    expect(flash.scores['terminalbench-4-1']).toBeGreaterThan(0);
    const out = buildCapabilityProfiles(records, {});
    expect(out['mistral-5-0-flash']).toEqual({
      briefcase: flash.scores['aa-briefcase'],
      reasoning: reasoningOf(flash),
    });
    for (const p of Object.values(out)) expect(p).not.toHaveProperty('coding');
  });
});

describe('buildCapabilityProfiles: score lookup', () => {
  it('ignores an evaluation id that is only inherited by a plain-object scores map', () => {
    // The parser hands out prototype-free maps, but ModelsPageRecord is typed as a
    // plain Record: `toString` is not an own score here and must not reach Math.max.
    const c = { 'coding-a': evaluation('coding-a'), toString: evaluation('toString') };
    const plain = rec({ slug: 'p', scores: { 'coding-a': 0.5 } });
    expect(Object.getPrototypeOf(plain.scores)).toBe(Object.prototype);
    expect(buildCapabilityProfiles([plain], c)).toEqual({ p: { coding: 1500 } });
  });
});

describe('buildCapabilityProfiles: slugs and variants', () => {
  const cat = { 'coding-a': evaluation('coding-a') };

  it('skips deprecated records, also when they would raise the value', () => {
    const out = buildCapabilityProfiles(
      [
        rec({ slug: 'gone', deprecated: true, scores: { 'aa-briefcase': 1900 } }),
        rec({ slug: 'kept', scores: { 'aa-briefcase': 1000 } }),
        rec({ slug: 'kept', deprecated: true, scores: { 'aa-briefcase': 1900 } }),
      ],
      cat
    );
    expect(out).toEqual({ kept: { briefcase: 1000 } });
  });

  it('a lower variant never overwrites a higher one, in either record order', () => {
    const high = rec({
      slug: 'm',
      suffix: 'Max',
      scores: { 'aa-briefcase': 1800, 'coding-a': 0.6 },
    });
    const low = rec({
      slug: 'm',
      suffix: 'Low',
      scores: { 'aa-briefcase': 1200, 'coding-a': 0.2 },
    });
    expect(buildCapabilityProfiles([high, low], cat)['m']).toEqual({
      briefcase: 1800,
      coding: 1800,
    });
    expect(buildCapabilityProfiles([low, high], cat)['m']).toEqual({
      briefcase: 1800,
      coding: 1800,
    });
  });

  it('takes each column from its own best variant', () => {
    const a = rec({ slug: 'm', scores: { 'aa-briefcase': 1800 } });
    const b = rec({ slug: 'm', scores: { 'aa-briefcase': 1200, 'coding-a': 0.5 } });
    expect(buildCapabilityProfiles([a, b], cat)['m']).toEqual({ briefcase: 1800, coding: 1500 });
  });

  it('a slug without any column value gets no entry, never zeros', () => {
    const out = buildCapabilityProfiles(
      [
        rec({ slug: 'bare' }),
        rec({ slug: 'zeros', scores: { 'aa-briefcase': 0, 'coding-a': 0 } }),
        rec({ slug: 'real', scores: { 'aa-briefcase': 7 } }),
      ],
      cat
    );
    expect(out).toEqual({ real: { briefcase: 7 } });
  });

  it('keys profiles by the record slug as it is', () => {
    const out = buildCapabilityProfiles(
      [rec({ slug: 'Odd.Slug_1', scores: { 'aa-briefcase': 5 } })],
      cat
    );
    expect(Object.keys(out)).toEqual(['Odd.Slug_1']);
  });

  it('returns {} for no records', () => {
    expect(buildCapabilityProfiles([], cat)).toEqual({});
  });
});

describe('buildCapabilityProfiles: hostile slugs', () => {
  const cat = { 'coding-a': evaluation('coding-a') };
  const columns = ['briefcase', 'coding', 'reasoning'];
  const scores = { 'aa-briefcase': 1000, 'coding-a': 0.5 };
  // The shared built-ins the probes check, and the afterEach cleans.
  const targets: Record<string, unknown>[] = [
    Object.prototype,
    Object as unknown as Record<string, unknown>,
    Function.prototype,
    Object.prototype.toString as unknown as Record<string, unknown>,
  ];

  // A failing run must not leave the columns on shared built-ins behind.
  afterEach(() => {
    for (const target of targets) {
      for (const column of columns) delete target[column];
    }
  });

  it('a __proto__ slug never writes onto Object.prototype and yields no entry', () => {
    const out = buildCapabilityProfiles(
      [rec({ slug: '__proto__', scores }), rec({ slug: 'safe', scores: { 'aa-briefcase': 5 } })],
      cat
    );
    const probe = {} as Record<string, unknown>;
    for (const column of columns) expect(probe[column]).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(out, '__proto__')).toBe(false);
    expect(Object.keys(out)).toEqual(['safe']);
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
  });

  it('constructor and toString slugs get a normal own entry, built-ins stay untouched', () => {
    const out = buildCapabilityProfiles(
      [rec({ slug: 'constructor', scores }), rec({ slug: 'toString', scores })],
      cat
    );
    expect(Object.prototype.hasOwnProperty.call(out, 'constructor')).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(out, 'toString')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(out, 'constructor')?.value).toEqual({
      briefcase: 1000,
      coding: 1500,
    });
    expect(Object.getOwnPropertyDescriptor(out, 'toString')?.value).toEqual({
      briefcase: 1000,
      coding: 1500,
    });
    for (const target of targets) {
      for (const column of columns) expect(target[column]).toBeUndefined();
    }
    expect(JSON.parse(JSON.stringify(out))).toEqual({
      constructor: { briefcase: 1000, coding: 1500 },
      toString: { briefcase: 1000, coding: 1500 },
    });
  });
});
