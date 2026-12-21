// test/aa-models-page.test.ts
// Pins the pure parser for the Artificial Analysis models leaderboard page
// (docs/plans/2026-12-21-capability-columns-from-models-page.md, T1). The
// GDPval page no longer carries the capability fields; the models page carries
// them per effort variant, as `scores` keyed by evaluation id, next to an
// evaluation catalog that says what each evaluation measures.
//
// The fixture is a trimmed copy of the real page of 2026-12-21 in its original
// escaped form; like scan-runner, the tests un-escape it with
// `.replace(/\\"/g, '"')` before parsing.

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { extractEvaluationCatalog, extractModelsPageRecords } from '../src/aa-models-page.js';
import type { ModelsPageRecord } from '../src/aa-models-page.js';

const fixture = (name: string): string =>
  fs.readFileSync(path.join(import.meta.dirname, 'fixtures', name), 'utf8');
const PAGE = fixture('aa-models-page-2026-12-21.txt').replace(/\\"/g, '"');

const records = extractModelsPageRecords(PAGE);
const bySlug = (slug: string): ModelsPageRecord[] => records.filter((r) => r.slug === slug);
const variant = (slug: string, effort: string): ModelsPageRecord => {
  const r = bySlug(slug).find((v) => v.suffix?.startsWith(effort));
  if (!r) throw new Error(`no ${effort} variant of ${slug} in the fixture`);
  return r;
};

const UUID_A = '11111111-1111-1111-1111-111111111111';
const UUID_B = '22222222-2222-2222-2222-222222222222';
const recordJson = (id: string, extra: string, scores: string): string =>
  `{"id":"${id}","release":{"slug":"synthetic-${id.slice(0, 2)}","name":"Synthetic"},"name":"Synthetic (Max)","shortName":"Syn","suffix":"Max","deprecated":false,${extra}"intelligenceIndex":12.5,"omniscience":null,"scores":${scores}}`;

describe('extractModelsPageRecords: the records', () => {
  it('yields one record per distinct id (15 in the fixture, the repeated one once)', () => {
    expect(records).toHaveLength(15);
    expect(new Set(records.map((r) => r.id)).size).toBe(15);
    expect(bySlug('mistral-5-0-nano')).toHaveLength(1);
  });

  it('keeps every effort variant of a model as its own record with a distinct suffix', () => {
    const sonnet = bySlug('claude-sonnet-5-5');
    expect(sonnet).toHaveLength(5);
    expect(new Set(sonnet.map((r) => r.suffix)).size).toBe(5);
    expect(sonnet.map((r) => r.suffix)).toContain('Max, Default Fallback');
    expect(bySlug('claude-opus-5-5')).toHaveLength(5);
  });

  it('reads id, slug, name, suffix, deprecated and the headline indexes', () => {
    const [flash] = bySlug('mistral-5-0-flash');
    expect(flash.id).toBe('44cb7922-27b5-4333-b054-108e6178a519');
    expect(flash.name).toBe('Mistral 5 Flash (Max)');
    expect(flash.suffix).toBe('Max');
    expect(flash.deprecated).toBe(false);
    expect(flash.intelligenceIndex).toBeCloseTo(36.67, 2);
    expect(flash.omniscience).toBeCloseTo(8.2, 2);
    expect(Number.isFinite(flash.scores['aa-briefcase'])).toBe(true);
    expect(Number.isFinite(flash.scores['terminalbench-4-1'])).toBe(true);
  });

  it('reports a missing intelligenceIndex as null and a null suffix as null', () => {
    const [granite] = bySlug('granite-4-2-3b');
    expect(granite.intelligenceIndex).toBeNull();
    expect(granite.suffix).toBeNull();
  });

  it('keeps a zero score as 0 and does not turn it into an absent key', () => {
    const [granite] = bySlug('granite-4-2-3b');
    expect(granite.scores).toHaveProperty('terminalbench-4-1');
    expect(granite.scores['terminalbench-4-1']).toBe(0);
  });

  it('drops null and non-finite scores but keeps the rest', () => {
    const html = recordJson(
      UUID_A,
      '',
      '{"aa-briefcase":1500.5,"hle-diamond":null,"scicode":0.25,"bad":"x","big":1e999}'
    );
    const [r] = extractModelsPageRecords(html);
    expect(r.scores).toEqual({ 'aa-briefcase': 1500.5, scicode: 0.25 });
    expect(r.scores).not.toHaveProperty('big');
    expect(r.omniscience).toBeNull();
  });

  it('carries different values per effort variant', () => {
    const low = variant('claude-sonnet-5-5', 'Low');
    const max = variant('claude-sonnet-5-5', 'Max');
    expect(low.scores['aa-briefcase']).toBeLessThan(max.scores['aa-briefcase']);
    expect(low.intelligenceIndex!).toBeLessThan(max.intelligenceIndex!);
    expect(low.id).not.toBe(max.id);
  });

  it('reads a string with an escaped backslash through the string-aware brace scan', () => {
    const html = `{"id":"${UUID_A}","release":{"slug":"back","name":"Back {x"},"name":"A\\\\B}","shortName":"AB","suffix":null,"deprecated":false,"intelligenceIndex":1,"omniscience":null,"scores":{}}`;
    const [r] = extractModelsPageRecords(html);
    expect(r.name).toBe('A\\B}');
    expect(r.slug).toBe('back');
  });

  it('finds records embedded in surrounding payload text and keeps the first of a repeated id', () => {
    const first = recordJson(UUID_A, '', '{"aa-briefcase":1}');
    const repeat = recordJson(UUID_A, '', '{"aa-briefcase":2}');
    const other = recordJson(UUID_B, '', '{"aa-briefcase":3}');
    const html = `noise [1,2] ${first},"x":${other}\n"y":${repeat} tail`;
    const out = extractModelsPageRecords(html);
    expect(out.map((r) => [r.id, r.scores['aa-briefcase']])).toEqual([
      [UUID_A, 1],
      [UUID_B, 3],
    ]);
  });
});

describe('extractEvaluationCatalog: the evaluation catalog', () => {
  const catalog = extractEvaluationCatalog(PAGE);

  it('keys entries by the last segment of href and reads their flags', () => {
    expect(catalog['terminalbench-4-1']).toMatchObject({
      id: 'terminalbench-4-1',
      name: 'Terminal-Bench 4.1 Benchmark',
      deprecated: false,
    });
    expect(catalog['terminalbench-4-1'].knowledge).toContain('coding');
    expect(catalog['terminalbench-4-1'].attributes).toContain('intelligence-index');
    expect(catalog['terminalbench-4-1'].skills).toContain('agentic');
  });

  it('marks the retired evaluations as deprecated', () => {
    expect(catalog['scicode'].deprecated).toBe(true);
    expect(catalog['gdpval-aa'].deprecated).toBe(true);
    expect(catalog['gdpval-aa'].attributes).toContain('legacy');
  });

  it('covers the evaluations the capability columns need', () => {
    for (const id of ['aa-briefcase', 'hle-diamond', 'frontiercode-2-0']) {
      expect(catalog[id], id).toBeDefined();
    }
  });

  it('turns missing arrays into [] and a missing deprecated flag into false; first occurrence wins', () => {
    const html =
      '{"name":"Bare","shortName":"B","href":"/evaluations/bare"},' +
      '{"name":"First","shortName":"F","href":"/evaluations/dup","deprecated":true,"skills":["coding"]},' +
      '{"name":"Second","shortName":"S","href":"/evaluations/dup","deprecated":false}';
    const c = extractEvaluationCatalog(html);
    expect(c['bare']).toEqual({
      id: 'bare',
      name: 'Bare',
      deprecated: false,
      attributes: [],
      knowledge: [],
      skills: [],
    });
    expect(c['dup'].name).toBe('First');
    expect(c['dup'].deprecated).toBe(true);
    expect(c['dup'].skills).toEqual(['coding']);
  });
});

describe('fail-closed parsing', () => {
  it('does not let a prototype-key evaluation id rewrite the catalog prototype', () => {
    const c = extractEvaluationCatalog(
      '{"name":"Evil","shortName":"E","href":"/evaluations/__proto__","skills":["coding"]},{"name":"Ok","shortName":"O","href":"/evaluations/ok"}'
    );
    expect(Object.keys(c)).toEqual(['ok']);
    expect((c as Record<string, unknown>).skills).toBeUndefined();
    expect(({} as Record<string, unknown>).skills).toBeUndefined();
  });

  it('returns prototype-free maps, so an absent key never resolves to an inherited member', () => {
    const c = extractEvaluationCatalog('{"name":"Ok","shortName":"O","href":"/evaluations/ok"}');
    expect(Object.getPrototypeOf(c)).toBeNull();
    expect((c as Record<string, unknown>)['constructor']).toBeUndefined();
    expect((c as Record<string, unknown>)['toString']).toBeUndefined();
    const [r] = extractModelsPageRecords(recordJson(UUID_A, '', '{"aa-briefcase":1}'));
    expect(Object.getPrototypeOf(r.scores)).toBeNull();
    expect((r.scores as Record<string, unknown>)['toString']).toBeUndefined();
    expect((r.scores as Record<string, unknown>)['constructor']).toBeUndefined();
  });

  it('neither pollutes nor exposes a "__proto__" score key', () => {
    const [r] = extractModelsPageRecords(
      recordJson(UUID_A, '', '{"__proto__":1,"aa-briefcase":2}')
    );
    expect(Object.keys(r.scores)).toEqual(['aa-briefcase']);
    expect(Object.getPrototypeOf(r.scores)).toBeNull();
    expect((r.scores as Record<string, unknown>)['__proto__']).toBeUndefined();
    expect(({} as Record<string, unknown>)['aa-briefcase']).toBeUndefined();
    expect(Object.getPrototypeOf({})).toBe(Object.prototype);
  });

  it('drops a record whose name carried an escaped quote (the un-escape contract desyncs it), keeping its neighbours', () => {
    // The page embeds each record JSON inside a JSON string, so its quotes
    // arrive as \" and its backslashes doubled. A name with a quote reads
    // \\\" there; the caller's replace(/\\"/g, '"') leaves \\" behind, which
    // JSON reads as a backslash followed by the end of the string.
    const inPageForm = (innerJson: string): string =>
      innerJson.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const named = (id: string, name: string): string =>
      recordJson(id, '', '{"aa-briefcase":2}').replace(
        '"name":"Synthetic (Max)"',
        `"name":${name}`
      );
    const quotedName = JSON.stringify('A "q" B');
    // Sanity: the same record is valid when handed over already un-escaped.
    expect(extractModelsPageRecords(named(UUID_B, quotedName)).map((r) => r.name)).toEqual([
      'A "q" B',
    ]);
    const after = '33333333-3333-3333-3333-333333333333';
    const page = [
      recordJson(UUID_A, '', '{"aa-briefcase":1}'),
      named(UUID_B, quotedName),
      recordJson(after, '', '{"aa-briefcase":3}'),
    ]
      .map(inPageForm)
      .join('\n')
      .replace(/\\"/g, '"');
    expect(extractModelsPageRecords(page).map((r) => r.id)).toEqual([UUID_A, after]);
  });

  it('returns [] and {} for an empty string', () => {
    expect(extractModelsPageRecords('')).toEqual([]);
    expect(extractEvaluationCatalog('')).toEqual({});
  });

  it('skips a truncated record at the end of the input, keeping the earlier ones', () => {
    const whole = recordJson(UUID_A, '', '{"aa-briefcase":1}');
    const cut = recordJson(UUID_B, '', '{"aa-briefcase":2}').slice(0, 150);
    expect(() => extractModelsPageRecords(`${whole}\n${cut}`)).not.toThrow();
    expect(extractModelsPageRecords(`${whole}\n${cut}`).map((r) => r.id)).toEqual([UUID_A]);
  });

  it('skips an unparsable record and a record without a release slug', () => {
    const broken = `{"id":"${UUID_A}","release":{"slug":"x"},"name":oops}`;
    const noSlug = `{"id":"${UUID_B}","release":{"name":"n"},"name":"n","scores":{}}`;
    const good = recordJson('33333333-3333-3333-3333-333333333333', '', '{}');
    const out = extractModelsPageRecords(`${broken}${noSlug}${good}`);
    expect(out.map((r) => r.id)).toEqual(['33333333-3333-3333-3333-333333333333']);
  });

  it('skips a truncated catalog entry without throwing', () => {
    const c = extractEvaluationCatalog(
      '{"name":"Ok","shortName":"O","href":"/evaluations/ok"},{"name":"Cut","shortName":"C","href":"/evaluations/cu'
    );
    expect(Object.keys(c)).toEqual(['ok']);
  });
});
