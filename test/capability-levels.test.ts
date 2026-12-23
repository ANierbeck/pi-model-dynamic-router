// test/capability-levels.test.ts
// The capability columns per effort level (docs/adr/0039-effort-levels-in-
// separate-stores.md, docs/plans/2026-12-21-effort-aware-benchmark.md step c):
// the models page names the variant of each record, so every column is kept
// per `slug@level` next to the plain profile (highest variant per column).

import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { extractEvaluationCatalog, extractModelsPageRecords } from '../src/aa-models-page.js';
import type { ModelsPageRecord } from '../src/aa-models-page.js';
import { buildCapabilityLevels, buildCapabilityProfiles } from '../src/capability-columns.js';
import { createScanRunner } from '../src/scan-runner.js';
import { SCORE_STORES } from '../src/score-store-diff.js';
import * as metricsModule from '../src/metrics.js';
import { SCRAPE_VERSION } from '../src/scan-runner.js';
import { routerLog } from '../src/logger.ts';
import {
  MODELS_URL,
  makeRt,
  modelsPagePayload,
  row,
  stubFetch,
} from './helpers/score-scrape-world.js';
import type { Cache } from '../src/types.js';

vi.mock('../src/logger.ts', async (orig) => {
  const actual = await orig<typeof import('../src/logger.ts')>();
  return { ...actual, routerLog: vi.fn(), warnLog: vi.fn() };
});

const originalFetch = globalThis.fetch;
afterEach(() => {
  vi.mocked(routerLog).mockClear();
  globalThis.fetch = originalFetch;
  metricsModule.setCache({ available_models: [] } as any);
});

const PAGE = fs
  .readFileSync(path.join(import.meta.dirname, 'fixtures', 'aa-models-page-2026-12-21.txt'), 'utf8')
  .replace(/\\"/g, '"');
const records = extractModelsPageRecords(PAGE);
const catalog = extractEvaluationCatalog(PAGE);
const levels = buildCapabilityLevels(records, catalog);

describe('buildCapabilityLevels', () => {
  it('keeps each column per effort variant', () => {
    expect(levels['claude-sonnet-5-5@low']).toEqual({
      briefcase: 1267.97,
      coding: 606.06,
      reasoning: 21.32,
    });
    expect(levels['claude-sonnet-5-5@max']).toEqual({
      briefcase: 1804.28,
      coding: 1954.55,
      reasoning: 45.24,
    });
  });

  it('reads "X, Default Fallback" as the level X', () => {
    expect(levels['claude-opus-5-5@max']?.briefcase).toBe(1788.57);
    expect(levels['claude-opus-5-5@xhigh']?.briefcase).toBe(1753);
  });

  it('writes no entry for a record without a level', () => {
    expect(Object.keys(levels).filter((k) => k.startsWith('granite-4-2-3b'))).toEqual([]);
  });

  it('the plain profile is the per-column maximum of the level entries', () => {
    const profiles = buildCapabilityProfiles(records, catalog);
    for (const slug of ['claude-sonnet-5-5', 'claude-opus-5-5']) {
      const mine = Object.entries(levels).filter(([k]) => k.startsWith(`${slug}@`));
      for (const column of ['briefcase', 'coding', 'reasoning'] as const) {
        const best = Math.max(...mine.map(([, p]) => p[column] ?? -Infinity));
        expect(profiles[slug]?.[column]).toBe(best);
      }
    }
  });

  it('keeps the higher value per column when two records name one level', () => {
    const rec = (suffix: string, briefcase: number): ModelsPageRecord => ({
      id: suffix,
      slug: 'x',
      name: 'X',
      suffix,
      deprecated: false,
      intelligenceIndex: null,
      omniscience: null,
      scores: { 'aa-briefcase': briefcase },
    });
    const out = buildCapabilityLevels([rec('High', 1500), rec('High, Default Fallback', 1600)], {});
    expect(out['x@high']).toEqual({ briefcase: 1600 });
  });

  it('skips deprecated records', () => {
    const dead: ModelsPageRecord = {
      id: 'd',
      slug: 'x',
      name: 'X',
      suffix: 'High',
      deprecated: true,
      intelligenceIndex: null,
      omniscience: null,
      scores: { 'aa-briefcase': 1500 },
    };
    expect(buildCapabilityLevels([dead], {})).toEqual({});
  });

  it('a hostile slug cannot reach the prototype', () => {
    const rec: ModelsPageRecord = {
      id: 'h',
      slug: '__proto__',
      name: 'H',
      suffix: 'High',
      deprecated: false,
      intelligenceIndex: null,
      omniscience: null,
      scores: { 'aa-briefcase': 1500 },
    };
    const out = buildCapabilityLevels([rec], {});
    expect(out['__proto__@high']).toEqual({ briefcase: 1500 });
    expect(({} as Record<string, unknown>)['briefcase']).toBeUndefined();
  });
});

describe('scan — capability_levels store', () => {
  it('is a score store', () => {
    expect(SCORE_STORES).toContain('capability_levels');
  });

  it('persists the level entries and leaves the plain profiles and the drift count alone', async () => {
    const cache: Cache = { available_models: [] } as any;
    stubFetch(row('a', 10), PAGE);
    await createScanRunner(makeRt(cache, () => {}, MODELS_URL)).scan(true);
    expect(cache.capability_levels?.['claude-sonnet-5-5@low']?.coding).toBe(606.06);
    expect(cache.capability_profiles?.['claude-sonnet-5-5']?.coding).toBe(1954.55);
    expect(Object.keys(cache.capability_profiles ?? {}).filter((k) => k.includes('@'))).toEqual([]);
    const plainWithCoding = Object.values(cache.capability_profiles ?? {}).filter(
      (p) => typeof p.coding === 'number'
    ).length;
    expect(cache.capability_column_fill?.coding?.count).toBe(plainWithCoding);
  });
});

describe('scan — the level stores never hold back the scrape stamp', () => {
  const stored = (n: number): Record<string, number> =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => [`old${i}@low`, 1000]));
  const gdpvalPage =
    '{"id":"id-1","displayName":"Alpha (low)","creator":{"name":"V"},"elo":1185,"confidenceInterval":"-1 / +1","releaseDate":"2026-01-01"}';

  async function scanWith(cache: Cache): Promise<void> {
    stubFetch(row('a', 10) + gdpvalPage, modelsPagePayload([['x', 1500]]));
    await createScanRunner(makeRt(cache, () => {}, MODELS_URL)).scan(true);
  }

  it('control: a healthy scrape stamps the version', async () => {
    const cache: Cache = { available_models: [] } as any;
    await scanWith(cache);
    expect(cache.scrape_version).toBe(SCRAPE_VERSION);
  });

  it('a level store that shrank below the ratio keeps its rows but does not block the stamp', async () => {
    const cache: Cache = {
      available_models: [],
      gdpval_levels: stored(100),
      capability_levels: stored(100),
    } as any;
    await scanWith(cache);
    expect(Object.keys(cache.gdpval_levels ?? {})).toContain('old99@low'); // kept, not dropped
    expect(cache.scrape_version).toBe(SCRAPE_VERSION);
  });

  it('logs when the records name no level although profiles were built', async () => {
    const cache: Cache = { available_models: [] } as any;
    stubFetch(
      row('a', 10),
      modelsPagePayload([['x', 1500]]).replace('"suffix":"Max"', '"suffix":null')
    );
    await createScanRunner(makeRt(cache, () => {}, MODELS_URL)).scan(true);
    expect(cache.capability_profiles?.x?.briefcase).toBe(1500);
    expect(cache.capability_levels).toBeUndefined();
    expect(
      vi
        .mocked(routerLog)
        .mock.calls.map((c) => String(c[0]))
        .join('\n')
    ).toMatch(/no capability level entries/i);
  });
});
