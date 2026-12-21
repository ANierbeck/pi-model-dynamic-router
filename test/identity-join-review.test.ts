// test/identity-join-review.test.ts
// Review round of the GDPval identity join (docs/plans/2026-12-21-gdpval-
// identity-join.md): three findings of the code review of 2026-12-21.
//   I1  a leaderboard id map that could not be read must not stamp the
//       scrape as complete or purge rows at once (version-bump retention)
//   I2  a derived slug is claimed like a written label key, so a lower
//       variant's label key cannot overwrite it
//   I3  a negative AA row must not block the Ollama estimate fallback

import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  createScanRunner,
  extractGdpvalRows,
  hasUsableGdpval,
  SCRAPE_VERSION,
} from '../src/scan-runner.js';
import * as metricsModule from '../src/metrics.js';
import { warnLog } from '../src/logger.js';
import { GDPVAL_URL, makeRt, modelsPagePayload, row } from './helpers/score-scrape-world.js';
import type { Cache } from '../src/types.js';

vi.mock('../src/logger.ts', async (orig) => {
  const actual = await orig<typeof import('../src/logger.ts')>();
  return { ...actual, debugLog: vi.fn(), routerLog: vi.fn(), warnLog: vi.fn(), errorLog: vi.fn() };
});

const originalFetch = globalThis.fetch;
const LEADERBOARD_URL = 'https://aa.test/leaderboard';

afterEach(() => {
  globalThis.fetch = originalFetch;
  metricsModule.setCache({ available_models: [] } as any);
  vi.mocked(warnLog).mockClear();
});

/** Serve the GDPval page; answer the leaderboard URL with `leaderboard` (null = network error). */
function stubPages(gdpval: string, leaderboard: string | null): void {
  globalThis.fetch = ((url: any) => {
    if (String(url) === GDPVAL_URL) return Promise.resolve(new Response(gdpval, { status: 200 }));
    if (String(url) === LEADERBOARD_URL && leaderboard !== null)
      return Promise.resolve(new Response(leaderboard, { status: 200 }));
    return Promise.reject(new Error('network disabled during test'));
  }) as typeof fetch;
}

const PAGE = row('a', 10) + row('b', 20);
// A models page with fresh capability profiles (and so id records), so a
// complete scrape stamps the version.
const MODELS_PAGE = modelsPagePayload([['x', 100]]);

const oldCache = (): Cache =>
  ({
    gdpval_scores: { a: 1, b: 2, 'old-real-slug': 777 },
    scrape_version: SCRAPE_VERSION - 1,
    models_cached: new Date().toISOString(),
    openrouter_pricing: {},
  }) as any;

describe('I1: an unreadable id map is a degraded scrape', () => {
  for (const [label, leaderboard] of [
    ['the leaderboard fetch fails', null],
    ['the leaderboard page has drifted (200, no id records)', '<html>nothing</html>'],
  ] as const) {
    it(`keeps stored rows and stays unstamped when ${label}`, async () => {
      const cache = oldCache();
      stubPages(PAGE, leaderboard);
      const rt = makeRt(cache);
      rt.LEADERBOARD_MODELS_URL = LEADERBOARD_URL;
      await createScanRunner(rt).scan(false);
      // not the version-bump purge: the weaker join must not delete rows
      expect(cache.gdpval_scores?.['old-real-slug']).toBe(777);
      // not stamped: the next scan retries the full join
      expect(cache.scrape_version).toBe(SCRAPE_VERSION - 1);
    });
  }

  it('warns when the page was read but carries no id records', async () => {
    const cache = oldCache();
    stubPages(PAGE, '<html>nothing</html>');
    const rt = makeRt(cache);
    rt.LEADERBOARD_MODELS_URL = LEADERBOARD_URL;
    await createScanRunner(rt).scan(false);
    const lines = vi.mocked(warnLog).mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => /no id records/i.test(l))).toBe(true);
  });

  it('a readable id map still purges at once and stamps (the normal version bump)', async () => {
    const cache = oldCache();
    stubPages(PAGE, MODELS_PAGE);
    const rt = makeRt(cache);
    rt.LEADERBOARD_MODELS_URL = LEADERBOARD_URL;
    await createScanRunner(rt).scan(false);
    expect(cache.gdpval_scores).not.toHaveProperty('old-real-slug');
    expect(cache.scrape_version).toBe(SCRAPE_VERSION);
  });

  it('a deliberately unset leaderboard URL is not degraded', async () => {
    const cache = oldCache();
    stubPages(PAGE, null);
    await createScanRunner(makeRt(cache)).scan(false);
    // not degraded: the version-bump purge runs
    expect(cache.gdpval_scores).not.toHaveProperty('old-real-slug');
    // but the capability columns come from the models page: without it the
    // scrape has no fresh profiles, so the stamp waits for a scan that has them
    expect(cache.scrape_version).toBe(SCRAPE_VERSION - 1);
  });
});

describe('I2: a derived slug is not overwritten by a lower variant label key', () => {
  it('keeps the highest variant on the family key', () => {
    const html =
      // derived: no page pair, no id-map entry -> slug foo-bar
      `{"id":"x-1","displayName":"Foo Bar (Max)","creator":{"name":"Z"},"elo":1500,"confidenceInterval":"-1 / +1","releaseDate":"2026-01-01"}` +
      // a lower variant the id map joins for real; its label key is also foo-bar
      `{"id":"x-2","displayName":"Foo Bar (Low)","creator":{"name":"Z"},"elo":900,"confidenceInterval":"-1 / +1","releaseDate":"2026-01-01"}`;
    const { scores } = extractGdpvalRows(html, { 'x-2': 'foo-bar-low' });
    expect(scores['foo-bar']).toBe(1500);
    expect(scores['foo-bar-low']).toBe(900);
  });
});

describe('I3: a negative AA row does not block the Ollama estimate', () => {
  const withScores = (scores: Record<string, number>): void => {
    metricsModule.setCache({ available_models: [], gdpval_scores: scores } as any);
    metricsModule.setGdpval(scores);
  };

  it('is not "usable" when the row is negative', () => {
    withScores({ 'negmodel-7b': -40 });
    expect(hasUsableGdpval('ollama/negmodel-7b')).toBe(false);
  });

  it('is usable for a positive row', () => {
    withScores({ 'posmodel-7b': 900 });
    expect(hasUsableGdpval('ollama/posmodel-7b')).toBe(true);
  });

  it('is not usable when nothing resolves', () => {
    withScores({ other: 5 });
    expect(hasUsableGdpval('ollama/unknown-thing-9b')).toBe(false);
  });
});

describe('Minor: the raw store shrinking is not a payload warning', () => {
  it('does not warn "AA payload shrank" for gdpval_unjoined (it follows the join)', async () => {
    const cache: Cache = {
      gdpval_unjoined: Object.fromEntries(
        Array.from({ length: 10 }, (_, i) => [
          `old-${i}`,
          { displayName: `Old ${i}`, elo: 100 + i, via: 'derived', slug: `old-${i}` },
        ])
      ),
      models_cached: new Date().toISOString(),
      openrouter_pricing: {},
    } as any;
    // one derived row: scraped 1 < 50 % of the 10 stored raw rows
    stubPages(
      `{"id":"id-left","displayName":"Leftover","creator":{"name":"Z"},"elo":50,"confidenceInterval":"-1 / +1","releaseDate":"2026-01-01"}`,
      null
    );
    await createScanRunner(makeRt(cache)).scan(true);
    const lines = vi.mocked(warnLog).mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => /payload shrank for gdpval_unjoined/.test(l))).toBe(false);
  });
});
