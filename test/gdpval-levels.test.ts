// test/gdpval-levels.test.ts
// GDPval per effort level (docs/adr/0039-effort-levels-in-separate-stores.md,
// docs/plans/2026-12-21-effort-aware-benchmark.md step b): the page's rows
// and the models page both name the variant; the plain store keeps its
// meaning (the highest variant) and the levels go to their own record.

import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createScanRunner, extractGdpvalRows } from '../src/scan-runner.js';
import { extractModelsPageRecords } from '../src/aa-models-page.js';
import { gdpvalLevelsFromRecords } from '../src/gdpval-levels.js';
import { SCORE_STORES } from '../src/score-store-diff.js';
import * as metricsModule from '../src/metrics.js';
import { MODELS_URL, makeRt, stubFetch } from './helpers/score-scrape-world.js';
import type { Cache } from '../src/types.js';

vi.mock('../src/logger.ts', async (orig) => {
  const actual = await orig<typeof import('../src/logger.ts')>();
  return { ...actual, routerLog: vi.fn(), warnLog: vi.fn() };
});

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  metricsModule.setCache({ available_models: [] } as any);
});

const fixture = (name: string): string =>
  fs.readFileSync(path.join(import.meta.dirname, 'fixtures', name), 'utf8');
const MODELS_PAGE = fixture('aa-models-page-2026-12-21.txt');

/** One Format B leaderboard row; the id maps to the slug through `idSlug`. */
const lbRow = (id: string, displayName: string, elo: number): string =>
  `{"id":"${id}","displayName":"${displayName}","creator":{"name":"V"},"elo":${elo},"confidenceInterval":"-1 / +1","releaseDate":"2026-01-01"}`;

const PAGE =
  lbRow('id-1', 'Alpha (low)', 1185.5) +
  lbRow('id-2', 'Alpha (Medium)', 1500) +
  lbRow('id-3', 'Alpha (Max, Default Fallback)', 1838) +
  lbRow('id-4', 'Alpha (max)', 1700) + // a second max row: the higher Elo owns the key
  lbRow('id-5', 'Beta', 1400) + // no variant: plain only
  lbRow('id-6', 'Gamma (Reasoning)', 1300) + // no level
  lbRow('id-7', 'Delta (Non-reasoning)', 900);
const ID_SLUG = {
  'id-1': 'alpha',
  'id-2': 'alpha',
  'id-3': 'alpha',
  'id-4': 'alpha',
  'id-5': 'beta',
  'id-6': 'gamma',
  'id-7': 'delta',
};

describe('extractGdpvalRows — per-level Elo', () => {
  const { scores, levels } = extractGdpvalRows(PAGE, ID_SLUG);

  it('keeps every named variant under slug@level', () => {
    expect(levels).toMatchObject({
      'alpha@low': 1185.5,
      'alpha@medium': 1500,
      'alpha@max': 1838,
      'delta@off': 900,
    });
  });

  it('the higher row owns a level two rows name', () => {
    expect(levels['alpha@max']).toBe(1838);
  });

  it('writes no level entry for a row without a level token', () => {
    expect(
      Object.keys(levels).filter((k) => k.startsWith('beta') || k.startsWith('gamma'))
    ).toEqual([]);
  });

  it('leaves the plain store as it was: the highest variant, no @ key', () => {
    expect(scores.alpha).toBe(1838);
    expect(Object.keys(scores).filter((k) => k.includes('@'))).toEqual([]);
  });
});

describe('gdpvalLevelsFromRecords — models page', () => {
  const records = extractModelsPageRecords(MODELS_PAGE.replace(/\\"/g, '"'));
  const levels = gdpvalLevelsFromRecords(records);

  it('reads gdpval-aa-normalized per named variant', () => {
    const sonnet = records.filter((r) => r.slug === 'claude-sonnet-5-5');
    const low = sonnet.find((r) => r.suffix?.startsWith('Low'));
    expect(low?.scores['gdpval-aa-normalized']).toBeGreaterThan(0);
    expect(levels['claude-sonnet-5-5@low']).toBe(low?.scores['gdpval-aa-normalized']);
  });

  it('skips records without a level, without a value, or deprecated', () => {
    const bare: ModelsPageRecordLike = rec({ suffix: null });
    const noValue: ModelsPageRecordLike = rec({ suffix: 'High', scores: {} });
    const dead: ModelsPageRecordLike = rec({ suffix: 'High', deprecated: true });
    expect(gdpvalLevelsFromRecords([bare, noValue, dead] as any)).toEqual({});
  });

  it('keeps the higher value when two records name the same slug and level, in either order', () => {
    const a = rec({ suffix: 'High', scores: { 'gdpval-aa-normalized': 1400 } });
    const b = rec({ suffix: 'High, Default Fallback', scores: { 'gdpval-aa-normalized': 1500 } });
    expect(gdpvalLevelsFromRecords([a, b] as any)['x@high']).toBe(1500);
    expect(gdpvalLevelsFromRecords([b, a] as any)['x@high']).toBe(1500);
  });
});

type ModelsPageRecordLike = Record<string, unknown>;
const rec = (over: ModelsPageRecordLike): ModelsPageRecordLike => ({
  id: 'i',
  slug: 'x',
  name: 'X',
  suffix: null,
  deprecated: false,
  intelligenceIndex: null,
  omniscience: null,
  scores: { 'gdpval-aa-normalized': 1500 },
  ...over,
});

describe('scan — gdpval_levels store', () => {
  it('is a score store', () => {
    expect(SCORE_STORES).toContain('gdpval_levels');
  });

  it('persists the page rows and fills gaps from the models page', async () => {
    const cache: Cache = { available_models: [] } as any;
    stubFetch(PAGE, MODELS_PAGE);
    const runner = createScanRunner(makeRt(cache, () => {}, MODELS_URL));
    await runner.scan(true);
    const levels = cache.gdpval_levels ?? {};
    expect(levels['alpha@low']).toBe(1185.5); // from the GDPval page
    expect(levels['claude-sonnet-5-5@low']).toBeGreaterThan(0); // filled from the models page
    expect(Object.keys(cache.gdpval_scores ?? {}).filter((k) => k.includes('@'))).toEqual([]);
  });

  it('a real GDPval row wins over the models page for the same slug@level', async () => {
    // a page pair makes the join authoritative (tier 'page'), not derived
    const page =
      '{"slug":"claude-sonnet-5-5","name":"Claude Sonnet 5.5 (low)"}' +
      lbRow('id-s', 'Claude Sonnet 5.5 (low)', 111);
    const cache: Cache = { available_models: [] } as any;
    stubFetch(page, MODELS_PAGE);
    await createScanRunner(makeRt(cache, () => {}, MODELS_URL)).scan(true);
    expect(cache.gdpval_levels?.['claude-sonnet-5-5@low']).toBe(111);
  });

  it('a DERIVED slug (a weak identity) neither beats the models page nor a real row', async () => {
    // derived: the name makes the slug up, AA's own slug differs on 12 of 142 rows
    const page =
      '{"slug":"epsilon","name":"Epsilon Pro (high)"}' +
      lbRow('id-e1', 'Epsilon Pro (high)', 1000) + // page pair: real
      lbRow('id-e2', 'Epsilon (high)', 1200) + // no pair, derives 'epsilon': higher Elo
      lbRow('id-s', 'Claude Sonnet 5.5 (low)', 111); // derived 'claude-sonnet-5-5'
    const cache: Cache = { available_models: [] } as any;
    stubFetch(page, MODELS_PAGE);
    await createScanRunner(makeRt(cache, () => {}, MODELS_URL)).scan(true);
    expect(cache.gdpval_levels?.['epsilon@high']).toBe(1000); // the real row, not the derived one
    // the models page carries AA's slug and value: it beats the derived row
    expect(cache.gdpval_levels?.['claude-sonnet-5-5@low']).toBe(1185.49);
  });

  it('keeps a stored level row a later scrape lacks (retention)', async () => {
    const cache: Cache = {
      available_models: [],
      gdpval_levels: { 'old@low': 900 },
    } as any;
    stubFetch(PAGE, MODELS_PAGE);
    const runner = createScanRunner(makeRt(cache, () => {}, MODELS_URL));
    await runner.scan(true);
    expect(cache.gdpval_levels?.['old@low']).toBe(900);
    expect(cache.gdpval_levels?.['alpha@low']).toBe(1185.5);
  });
});
