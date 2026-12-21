// test/gdpval-unjoined-store.test.ts
// The raw store for rows the scrape could not join authoritatively
// (docs/plans/2026-12-21-gdpval-identity-join.md, step 7): every leaderboard
// row whose slug is only DERIVED from its name — or that has no slug at all —
// is kept as read, keyed by AA's stable id, so a wrong or missing join can be
// debugged and corrected offline from the real rows instead of from a log
// line. It never gates routing and runs through the retention diff like the
// other score stores.

import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  createScanRunner,
  extractGdpvalRows,
  extractLeaderboardIdSlugs,
  SCRAPE_VERSION,
} from '../src/scan-runner.js';
import { SCORE_STORES } from '../src/score-store-diff.js';
import * as metricsModule from '../src/metrics.js';
import { GDPVAL_URL, makeRt, profilesPayload } from './helpers/score-scrape-world.js';
import type { Cache } from '../src/types.js';

vi.mock('../src/logger.ts', async (orig) => {
  const actual = await orig<typeof import('../src/logger.ts')>();
  return { ...actual, debugLog: vi.fn(), routerLog: vi.fn(), warnLog: vi.fn(), errorLog: vi.fn() };
});

const fixture = (name: string): string =>
  fs.readFileSync(path.join(import.meta.dirname, 'fixtures', name), 'utf8');
const PAGE = fixture('aa-gdpval-page-2026-12-21.txt');
const LEADERBOARD = fixture('aa-leaderboard-models-2026-12-21.txt');
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  metricsModule.setCache({ available_models: [] } as any);
});

const rowJson = (id: string, name: string, elo: number): string =>
  `{"id":"${id}","displayName":"${name}","creator":{"name":"Acme"},"elo":${elo},"confidenceInterval":"-9 / +9","releaseDate":"2026-03-04"}`;

describe('extractGdpvalRows: the unjoined rows', () => {
  const { unjoined } = extractGdpvalRows(PAGE, extractLeaderboardIdSlugs(LEADERBOARD));
  const byName = (name: string) => Object.values(unjoined).find((r) => r.displayName === name);

  it('keeps a derived row as read, keyed by its AA id', () => {
    const r = byName('Mistral Large 4 Preview');
    expect(r).toEqual({
      displayName: 'Mistral Large 4 Preview',
      creator: 'Mistral',
      elo: 1434.02,
      confidenceInterval: '-22 / +22',
      releaseDate: '2026-10-06',
      via: 'derived',
      slug: 'mistral-large-4-preview',
    });
    expect(unjoined['34fc646a-0174-470e-9e62-d8df452210b3']).toBe(r);
  });

  it('keeps a negative-Elo row and the lower variants of a derived slug too', () => {
    expect(byName('Gemma 3 27B Instruct')?.elo).toBe(-398.42);
    expect(byName('GPT-6 Sol (Max)')?.via).toBe('derived');
    expect(byName('GPT-6 Sol (High)')?.via).toBe('derived'); // shadowed by the Max row, still raw data
    expect(byName('GPT-6 Sol (Low)')?.via).toBe('derived');
  });

  it('leaves out rows an authoritative tier joined (page pair, AA id)', () => {
    expect(byName('Claude Sonnet 5.5 (Max, Default Fallback)')).toBeUndefined();
    expect(byName('Magistral Medium 1.2')).toBeUndefined(); // id map
    expect(byName('DeepSeek V4 Pro 0813 (High)')).toBeUndefined(); // id map, lower variant
    expect(Object.keys(unjoined)).toHaveLength(7);
  });

  it('keeps a row no slug can be made for, as via "none"', () => {
    const { unjoined: u, stats } = extractGdpvalRows(rowJson('id-none', '(Max)', 5));
    expect(u['id-none']).toMatchObject({ displayName: '(Max)', via: 'none', elo: 5 });
    expect(u['id-none']?.slug).toBeUndefined();
    expect(stats.dropped).toBe(1);
  });
});

describe('scan(): the gdpval_unjoined store', () => {
  const runScan = async (cache: Cache, html: string): Promise<void> => {
    globalThis.fetch = ((url: any) =>
      String(url) === GDPVAL_URL
        ? Promise.resolve(
            new Response(html + profilesPayload([['cap-model', 1500]]), { status: 200 })
          )
        : Promise.reject(new Error('network disabled during test'))) as typeof fetch;
    await createScanRunner(makeRt(cache)).scan(true);
  };
  const freshCache = (): Cache =>
    ({ models_cached: new Date().toISOString(), openrouter_pricing: {} }) as any;

  it('is a score store like the others (diff, rollback copy, status line)', () => {
    expect(SCORE_STORES).toContain('gdpval_unjoined');
  });

  it('persists the unjoined rows into the cache', async () => {
    const cache = freshCache();
    await runScan(cache, rowJson('id-a', 'Alpha One (Max)', 900) + rowJson('id-b', 'Beta', 800));
    expect(cache.gdpval_unjoined?.['id-a']).toMatchObject({ via: 'derived', slug: 'alpha-one' });
    expect(cache.gdpval_unjoined?.['id-b']).toMatchObject({ via: 'derived', slug: 'beta' });
    expect(cache.gdpval_scores?.['alpha-one']).toBe(900);
  });

  it('keeps earlier raw rows when a later scrape joins fewer rows without a slug', async () => {
    const cache = freshCache();
    const many = Array.from({ length: 6 }, (_, i) =>
      rowJson(`id-${i}`, `Model ${i}`, 100 + i)
    ).join('');
    await runScan(cache, many);
    expect(Object.keys(cache.gdpval_unjoined ?? {})).toHaveLength(6);

    // the next scrape has only one of them: the five others are kept (retention)
    await runScan(cache, rowJson('id-0', 'Model 0', 100) + rowJson('id-x', 'Model X', 50));
    expect(Object.keys(cache.gdpval_unjoined ?? {})).toHaveLength(7);
  });

  it('a shrunken raw store does not make the scrape partial (the version gets stamped)', async () => {
    // ten raw rows stored from earlier scrapes, no version stamp yet
    const cache = freshCache();
    cache.gdpval_unjoined = Object.fromEntries(
      Array.from({ length: 10 }, (_, i) => [
        `old-${i}`,
        { displayName: `Old ${i}`, elo: 100 + i, via: 'derived' as const, slug: `old-${i}` },
      ])
    );
    // the payload joins its rows on a real pair, bar one that is still unjoined:
    // scraped 1 < 50 % of the 10 stored, so the raw store reports itself partial
    await runScan(
      cache,
      `{"slug":"model-1","name":"Model 1"}` +
        rowJson('id-1', 'Model 1', 101) +
        rowJson('id-left', 'Leftover', 50)
    );
    // that is no reason to retry the whole scrape: only the real stores decide the stamp
    expect(cache.score_scrape_last?.stores.gdpval_unjoined?.partial).toBe(true);
    expect(cache.score_scrape_last?.stores.gdpval_scores?.partial).toBe(false);
    expect(cache.scrape_version).toBe(SCRAPE_VERSION);
    // nothing of the raw store was dropped
    expect(Object.keys(cache.gdpval_unjoined ?? {}).length).toBe(11);
  });

  it('writes no store when every row joined authoritatively', async () => {
    const cache = freshCache();
    await runScan(cache, `{"slug":"model-0","name":"Model 0"}` + rowJson('id-0', 'Model 0', 100));
    expect(cache.gdpval_unjoined).toBeUndefined();
  });
});
