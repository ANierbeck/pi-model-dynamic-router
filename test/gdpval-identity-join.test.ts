// test/gdpval-identity-join.test.ts
// The GDPval join reads every leaderboard row (docs/plans/2026-12-21-gdpval-
// identity-join.md). On 2026-12-21 extractGdpvalScores joined the 323 rows of
// the AA page through only 81 embedded slug/name pairs and dropped 226 of them
// silently (13 of 14 Mistral rows), plus 27 rows with a negative Elo.
//
// The fixtures are trimmed from the REAL pages of that day (JSON quotes
// escaped as on the page): test/fixtures/aa-gdpval-page-2026-12-21.txt (12
// rows, deliberately NOT sorted by Elo — the real page is not either) and
// test/fixtures/aa-leaderboard-models-2026-12-21.txt (the id -> release.slug
// records of the leaderboard page for those rows).

import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  createScanRunner,
  extractGdpvalRows,
  extractGdpvalScores,
  extractLeaderboardIdSlugs,
  formatJoinStats,
  needsGdpvalScrape,
  SCRAPE_VERSION,
} from '../src/scan-runner.js';
import * as metricsModule from '../src/metrics.js';
import { routerLog } from '../src/logger.js';
import { GDPVAL_URL, makeRt, row } from './helpers/score-scrape-world.js';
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
  vi.mocked(routerLog).mockClear();
});

describe('extractLeaderboardIdSlugs', () => {
  it('maps AA ids to release slugs from the leaderboard page', () => {
    const map = extractLeaderboardIdSlugs(LEADERBOARD);
    expect(Object.keys(map)).toHaveLength(5);
    expect(map['864da2a5-156c-45fd-873c-8923be91914f']).toBe('magistral-medium-2509');
  });

  it('yields an empty map for a payload it cannot read', () => {
    expect(extractLeaderboardIdSlugs('<html>nothing</html>')).toEqual({});
  });
});

describe('extractGdpvalRows: every row is joined or counted', () => {
  const idSlug = extractLeaderboardIdSlugs(LEADERBOARD);
  const { scores, stats } = extractGdpvalRows(PAGE, idSlug);

  it('still joins the rows the page itself pairs (page tier)', () => {
    expect(scores['claude-sonnet-5-5']).toBe(1837.82);
    expect(scores['claude-haiku-5-5']).toBe(1629.15);
  });

  it('joins a Mistral row the page has no pair for, via the id map', () => {
    expect(scores['magistral-medium-2509']).toBe(178.25);
  });

  it('derives a slug from the name when neither the page nor the id map knows the row', () => {
    expect(scores['mistral-large-4-preview']).toBe(1434.02);
  });

  it('keeps a negative Elo as a value (it ranks last, the row is not dropped)', () => {
    expect(scores['gemma-3-27b-instruct']).toBe(-398.42);
    expect(scores['gemma-3-12b-instruct']).toBe(-398.65);
  });

  it('lets the HIGHEST variant own a shared slug although the page lists the low one first', () => {
    expect(scores['deepseek-v4-pro']).toBe(1458.79); // id map: High 1337.4 first, Max 1458.79 second
    expect(scores['gpt-6-sol']).toBe(1518.16); // derived: Low, Max, High in page order
  });

  it('counts every row: nothing is silently dropped', () => {
    expect(stats).toEqual({ rows: 12, page: 2, idMap: 2, derived: 5, shadowed: 3, dropped: 0 });
  });

  it('formats the counts as one log line', () => {
    expect(formatJoinStats(stats)).toBe(
      'GDPval rows 12: 2 page, 2 id-map, 5 derived, 3 shadowed (lower variants), 0 dropped'
    );
  });

  it('still derives a slug when no id map could be fetched (second fetch failed)', () => {
    const lone = extractGdpvalRows(PAGE);
    expect(lone.scores['magistral-medium-1-2']).toBe(178.25);
    expect(lone.stats.idMap).toBe(0);
    expect(lone.stats.dropped).toBe(0);
  });

  it('extractGdpvalScores returns the same scores as extractGdpvalRows', () => {
    expect(extractGdpvalScores(PAGE, idSlug)).toEqual(scores);
  });
});

describe('derived slugs are fill-if-absent', () => {
  it('never overwrites a key a real slug owns', () => {
    const html =
      // Format A owns glm-5 with 1500
      `{"label":"GLM-5","gdpvalAaElo":[{"@type":"PropertyValue","name":"mid","value":1500}],"detailsUrl":"/models/glm-5"}` +
      // a Format B row whose derived slug is also glm-5, with another Elo
      `{"id":"x-1","displayName":"GLM 5 (Low)","creator":{"name":"Z"},"elo":900,"confidenceInterval":"-1 / +1","releaseDate":"2026-01-01"}`;
    const { scores, stats } = extractGdpvalRows(html);
    expect(scores['glm-5']).toBe(1500);
    expect(stats.shadowed).toBe(1);
  });
});

describe('scan(): the identity join in the runner', () => {
  it('stamps SCRAPE_VERSION 6 (the effort-level stores are new)', () => {
    expect(SCRAPE_VERSION).toBe(6);
  });

  it('a cache stamped 5 (no level stores) scrapes once more; a stamped 6 does not', () => {
    expect(needsGdpvalScrape({ gdpval_scraped: true, scrape_version: 5 } as Cache, false)).toBe(
      true
    );
    expect(
      needsGdpvalScrape({ gdpval_scraped: true, scrape_version: SCRAPE_VERSION } as Cache, false)
    ).toBe(false);
  });

  it('fetches the leaderboard page once per scan and joins a row through the id map', async () => {
    const calls: string[] = [];
    globalThis.fetch = ((url: any) => {
      calls.push(String(url));
      if (String(url) === GDPVAL_URL)
        return Promise.resolve(
          new Response(
            `{"id":"aaaaaaaa-0000-0000-0000-000000000001","displayName":"Mystery Model (Max)","creator":{"name":"V"},"elo":1111,"confidenceInterval":"-1 / +1","releaseDate":"2026-01-01"}` +
              row('plain-one', 1200),
            { status: 200 }
          )
        );
      if (String(url) === 'https://aa.test/leaderboard')
        return Promise.resolve(
          new Response(
            `{"id":"aaaaaaaa-0000-0000-0000-000000000001","release":{"slug":"mystery-model","name":"x"},"name":"x"}`,
            { status: 200 }
          )
        );
      return Promise.reject(new Error('network disabled during test'));
    }) as typeof fetch;
    const cache: Cache = {
      models_cached: new Date().toISOString(),
      openrouter_pricing: {},
    } as any;
    const rt = makeRt(cache);
    rt.LEADERBOARD_MODELS_URL = 'https://aa.test/leaderboard';

    await createScanRunner(rt).scan(true);

    expect(calls.filter((u) => u === 'https://aa.test/leaderboard')).toHaveLength(1);
    expect(cache.gdpval_scores?.['mystery-model']).toBe(1111);
    expect(cache.gdpval_scores?.['plain-one']).toBe(1200);
    const lines = vi.mocked(routerLog).mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => /\[scan\] GDPval rows 2: 1 page, 1 id-map, 0 derived/.test(l))).toBe(
      true
    );
  });

  it('falls back to page pairs and derived slugs when the leaderboard fetch fails', async () => {
    globalThis.fetch = ((url: any) =>
      String(url) === GDPVAL_URL
        ? Promise.resolve(
            new Response(
              `{"id":"bbbbbbbb-0000-0000-0000-000000000002","displayName":"Mystery Model (Max)","creator":{"name":"V"},"elo":1111,"confidenceInterval":"-1 / +1","releaseDate":"2026-01-01"}`,
              { status: 200 }
            )
          )
        : Promise.reject(new Error('network disabled during test'))) as typeof fetch;
    const cache: Cache = {
      models_cached: new Date().toISOString(),
      openrouter_pricing: {},
    } as any;
    const rt = makeRt(cache);
    rt.LEADERBOARD_MODELS_URL = 'https://aa.test/leaderboard';

    await createScanRunner(rt).scan(true);

    expect(cache.gdpval_scores?.['mystery-model']).toBe(1111); // derived from the name
  });
});
