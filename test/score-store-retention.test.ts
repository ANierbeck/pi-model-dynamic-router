// test/score-store-retention.test.ts
// A scrape must not destroy the stored scores
// (docs/plans/2026-12-21-score-store-retention.md). On 2026-12-21 a forced
// /router scan met an Artificial Analysis payload the extractor could read
// only 46 rows from and REPLACED gdpval_scores (337 -> 80),
// capability_profiles and gdpval_provenance with it. The scrape is now
// applied as a diff: added/changed rows apply, missing rows are kept until
// they have been absent for the retention window AND enough non-partial
// scrapes; a scrape below the shrink ratio is partial (nothing dropped, no
// counters advanced, scrape_version unstamped).
//
// Driven through createScanRunner with globalThis.fetch stubbed — the same
// hermetic pattern as test/aa-capability-scan-persist.test.ts.

import { describe, it, expect, afterEach } from 'vitest';
import { createScanRunner, SCRAPE_VERSION } from '../src/scan-runner.js';
import * as metricsModule from '../src/metrics.js';
import {
  applyScrape,
  DEFAULT_SCORE_RETENTION,
  formatScrapeSummary,
} from '../src/score-store-diff.js';
import { CacheManager } from '../src/cache.js';
import { registerRouterCommand, runRouterCommand } from './helpers/router-command.ts';
import type { Cache } from '../src/types.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const GDPVAL_URL = 'https://aa.test/gdpval';
const originalFetch = globalThis.fetch;
const DAY = 24 * 60 * 60 * 1000;

function makeRt(cache: Cache, rollbacks: unknown[] = []) {
  return {
    cache,
    cacheManager: {
      saveCache: () => {},
      saveScoreRollback: (snapshot: unknown) => rollbacks.push(snapshot),
    },
    cfg: {} as any,
    GDPVAL_URL,
    generateDynamicConfig: async () => {},
    MODELS_TTL: 1000 * 60 * 60 * 24 * 30,
    saveCache: () => {},
    scanning: false,
    sessionCtx: {},
  } as any;
}

function stubFetch(html: string) {
  globalThis.fetch = ((url: any) => {
    if (String(url) === GDPVAL_URL) {
      return Promise.resolve(new Response(html, { status: 200 })) as any;
    }
    return Promise.reject(new Error('network disabled during test'));
  }) as typeof fetch;
}

/** One Format B leaderboard row plus its slug/name pair: score + provenance. */
function row(slug: string, elo: number, creator = 'Vendor'): string {
  const name = `Name ${slug}`;
  return (
    `{"slug":"${slug}","name":"${name}"}` +
    `{"id":"id-${slug}","displayName":"${name}","creator":{"name":"${creator}"},"elo":${elo},"confidenceInterval":"-1 / +1","releaseDate":"2026-01-01"}`
  );
}

/** One capability record with a reasoning blend (so the scrape counts as fresh). */
function profileRecord(slug: string, briefcase: number): string {
  const hex12 = Buffer.from(slug).toString('hex').padStart(12, '0').slice(-12);
  return `{"id":"11111111-1111-1111-1111-${hex12}","slug":"${slug}","name":"P ${slug}","shortName":"P","intelligenceIndex":50,"omniscience":40,"hleDiamond":0.6,"briefcaseElo":${briefcase}}`;
}
function profilesPayload(entries: Array<[string, number]>): string {
  return `{"slug":"gdpval-aa","initialModels":[${entries.map(([s, b]) => profileRecord(s, b)).join(',')}]}`;
}

function storedScores(n: number): Record<string, number> {
  return Object.fromEntries(Array.from({ length: n }, (_, i) => [`old-${i}`, 1000 + i]));
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  metricsModule.setCache({ available_models: [] } as any);
});

describe('scan(): a partial scrape keeps the stored rows', () => {
  it('keeps every stored gdpval row when the payload shrank below the ratio, and applies new/changed rows', async () => {
    const cache: Cache = {
      gdpval_scores: storedScores(10),
      models_cached: new Date().toISOString(),
      openrouter_pricing: {},
    } as any;
    // 2 rows against 10 stored: partial. old-0 changes, fresh-1 is new.
    stubFetch(row('old-0', 1500) + row('fresh-1', 900));
    await createScanRunner(makeRt(cache)).scan(true);

    for (let i = 1; i < 10; i++) expect(cache.gdpval_scores?.[`old-${i}`]).toBe(1000 + i);
    expect(cache.gdpval_scores?.['old-0']).toBe(1500);
    expect(cache.gdpval_scores?.['fresh-1']).toBe(900);
    expect(cache.score_scrape_last?.stores.gdpval_scores?.partial).toBe(true);
  });

  it('keeps stored capability_profiles and gdpval_provenance rows on a partial scrape', async () => {
    const profiles = Object.fromEntries(
      Array.from({ length: 6 }, (_, i) => [`cap-${i}`, { briefcase: 1200 + i }])
    );
    const provenance = Object.fromEntries(
      Array.from({ length: 6 }, (_, i) => [`cap-${i}`, { creator: 'Old', displayName: `D${i}` }])
    );
    const cache: Cache = {
      capability_profiles: profiles,
      gdpval_provenance: provenance,
      models_cached: new Date().toISOString(),
      openrouter_pricing: {},
    } as any;
    stubFetch(profilesPayload([['cap-0', 1300]]) + row('cap-0', 1400, 'New'));
    await createScanRunner(makeRt(cache)).scan(true);

    for (let i = 1; i < 6; i++) {
      expect(cache.capability_profiles?.[`cap-${i}`]).toEqual({ briefcase: 1200 + i });
      expect(cache.gdpval_provenance?.[`cap-${i}`]).toEqual({
        creator: 'Old',
        displayName: `D${i}`,
      });
    }
    expect(cache.capability_profiles?.['cap-0']?.briefcase).toBe(1300);
    expect(cache.gdpval_provenance?.['cap-0']?.creator).toBe('New');
  });

  it('does not stamp scrape_version on a partial scrape, so the next scan retries', async () => {
    const cache: Cache = {
      gdpval_scores: storedScores(10),
      models_cached: new Date().toISOString(),
      openrouter_pricing: {},
    } as any;
    stubFetch(profilesPayload([['old-0', 1300]]) + row('old-0', 1500));
    await createScanRunner(makeRt(cache)).scan(true);
    expect(cache.scrape_version).toBeUndefined();
  });

  it('stamps scrape_version on a complete scrape with fresh profiles', async () => {
    const cache: Cache = {
      gdpval_scores: { a: 1, b: 2 },
      models_cached: new Date().toISOString(),
      openrouter_pricing: {},
    } as any;
    stubFetch(profilesPayload([['a', 1300]]) + row('a', 1100) + row('b', 1200));
    await createScanRunner(makeRt(cache)).scan(true);
    expect(cache.scrape_version).toBe(SCRAPE_VERSION);
    expect(cache.score_scrape_last?.stores.gdpval_scores?.partial).toBe(false);
  });
});

describe('scan(): rows missing from a complete scrape age out', () => {
  it('keeps a missing row on its first absent scrape', async () => {
    const cache: Cache = {
      gdpval_scores: { a: 1, b: 2, ghost: 3 },
      models_cached: new Date().toISOString(),
      openrouter_pricing: {},
    } as any;
    stubFetch(row('a', 10) + row('b', 20));
    await createScanRunner(makeRt(cache)).scan(true);
    expect(cache.gdpval_scores?.ghost).toBe(3);
    expect(cache.score_last_seen?.gdpval_scores?.ghost?.absent).toBe(1);
  });

  it('drops a row absent for the retention window and enough scrapes', async () => {
    const longAgo = new Date(Date.now() - 31 * DAY).toISOString();
    const cache: Cache = {
      gdpval_scores: { a: 1, b: 2, ghost: 3 },
      score_last_seen: { gdpval_scores: { ghost: { at: longAgo, absent: 2 } } },
      models_cached: new Date().toISOString(),
      openrouter_pricing: {},
    } as any;
    stubFetch(row('a', 10) + row('b', 20));
    await createScanRunner(makeRt(cache)).scan(true);
    expect(cache.gdpval_scores).not.toHaveProperty('ghost');
    expect(cache.score_last_seen?.gdpval_scores).not.toHaveProperty('ghost');
    expect(cache.score_scrape_last?.stores.gdpval_scores?.dropped).toBe(1);
  });
});

describe('scan(): rollback copy', () => {
  it('saves the previous stores before a scrape that changes rows', async () => {
    const rollbacks: any[] = [];
    const cache: Cache = {
      gdpval_scores: { a: 1, b: 2 },
      models_cached: new Date().toISOString(),
      openrouter_pricing: {},
    } as any;
    stubFetch(row('a', 10) + row('b', 2));
    await createScanRunner(makeRt(cache, rollbacks)).scan(true);
    expect(rollbacks).toHaveLength(1);
    expect(rollbacks[0].stores.gdpval_scores).toEqual({ a: 1, b: 2 });
  });

  it('saves no copy when the scrape changes nothing', async () => {
    const rollbacks: any[] = [];
    const cache: Cache = {
      gdpval_scores: { a: 1, b: 2 },
      models_cached: new Date().toISOString(),
      openrouter_pricing: {},
    } as any;
    stubFetch(row('a', 1) + row('b', 2));
    await createScanRunner(makeRt(cache, rollbacks)).scan(true);
    expect(rollbacks).toHaveLength(0);
  });
});

describe('applyScrape (pure diff)', () => {
  const now = new Date('2026-12-21T12:00:00Z');

  it('classifies added, changed and missing rows', () => {
    const r = applyScrape({ a: 1, b: 2, c: 3 }, { a: 1, b: 5, d: 4 }, undefined, now);
    expect(r.next).toEqual({ a: 1, b: 5, c: 3, d: 4 });
    expect(r.summary).toMatchObject({
      stored: 3,
      scraped: 3,
      added: 1,
      changed: 1,
      missing: 1,
      dropped: 0,
      partial: false,
    });
  });

  it('flags partial exactly below the shrink ratio', () => {
    const stored = { a: 1, b: 2, c: 3, d: 4 };
    expect(applyScrape(stored, { a: 1, b: 2 }, undefined, now).summary.partial).toBe(false);
    expect(applyScrape(stored, { a: 1 }, undefined, now).summary.partial).toBe(true);
  });

  it('a partial scrape neither drops rows nor advances absence counters', () => {
    const lastSeen = { c: { at: '2026-01-01T00:00:00Z', absent: 9 } };
    const r = applyScrape({ a: 1, b: 2, c: 3 }, { a: 1 }, lastSeen, now);
    expect(r.next).toHaveProperty('c', 3);
    expect(r.lastSeen.c.absent).toBe(9);
  });

  it('needs both the window and the scrape count before dropping', () => {
    const old = new Date(now.getTime() - 40 * DAY).toISOString();
    const recent = new Date(now.getTime() - 2 * DAY).toISOString();
    const n = DEFAULT_SCORE_RETENTION.minAbsentScrapes;
    // old enough, but too few absent scrapes after this one
    expect(
      applyScrape({ a: 1, g: 2 }, { a: 1 }, { g: { at: old, absent: n - 2 } }, now).next
    ).toHaveProperty('g');
    // enough scrapes, too recent
    expect(
      applyScrape({ a: 1, g: 2 }, { a: 1 }, { g: { at: recent, absent: n } }, now).next
    ).toHaveProperty('g');
    // both
    expect(
      applyScrape({ a: 1, g: 2 }, { a: 1 }, { g: { at: old, absent: n - 1 } }, now).next
    ).not.toHaveProperty('g');
  });

  it('compares object rows by value', () => {
    const r = applyScrape({ a: { creator: 'X' } }, { a: { creator: 'X' } }, undefined, now);
    expect(r.summary.changed).toBe(0);
  });

  it('an empty scrape changes nothing', () => {
    const r = applyScrape({ a: 1 }, {}, undefined, now);
    expect(r.next).toEqual({ a: 1 });
    expect(r.summary.partial).toBe(true);
  });
});

describe('CacheManager.saveScoreRollback', () => {
  it('writes one private rollback file next to the scan cache, overwritten each time', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'score-rollback-'));
    try {
      const cm = new CacheManager(dir, {} as Cache);
      cm.saveScoreRollback({ at: 'first', stores: {} });
      cm.saveScoreRollback({ at: 'second', stores: { gdpval_scores: { a: 1 } } });
      const file = path.join(dir, '.cache', 'score-stores.prev.json');
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
        at: 'second',
        stores: { gdpval_scores: { a: 1 } },
      });
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('/router status shows the last scrape diff', () => {
  it('prints the formatted summary line', async () => {
    const def = registerRouterCommand({
      cache: {
        score_scrape_last: {
          at: '2026-12-21T08:58:00.000Z',
          stores: {
            gdpval_scores: {
              stored: 337,
              scraped: 46,
              added: 0,
              changed: 3,
              missing: 291,
              dropped: 0,
              partial: true,
            },
          },
        },
      },
      rateLimitManager: { getLimits: () => new Map() },
      isLimited: () => false,
      limitSecs: () => 0,
      getUsage: () => undefined,
      getTopModels: () => [],
      getM: () => undefined,
      costMux: () => 1,
      pins: new Map(),
      served: new Map(),
    });
    const out = (await runRouterCommand(def, '')).join('\n');
    expect(out).toContain('last AA scrape 2026-12-21 08:58Z: gdpval_scores 337 -> 46 scraped');
  });
});

describe('formatScrapeSummary', () => {
  it('names the partial store and its counts', () => {
    const line = formatScrapeSummary({
      at: '2026-12-21T08:58:00.000Z',
      stores: {
        gdpval_scores: {
          stored: 337,
          scraped: 46,
          added: 0,
          changed: 3,
          missing: 291,
          dropped: 0,
          partial: true,
        },
      },
    });
    expect(line).toContain('2026-12-21 08:58');
    expect(line).toContain('gdpval_scores 337 -> 46 scraped');
    expect(line).toContain('partial: stored rows kept');
  });
});
