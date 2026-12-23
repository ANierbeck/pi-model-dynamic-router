// test/score-store-retention-review.test.ts
// Review round on the score-store retention fix (2026-12-21): the three
// Important findings and the Minor ones, each red-first against 40f5c43.
//   I1  the shrink ratio must not count rows that are only being retained
//   I2  a SCRAPE_VERSION bump purges rows the fixed extractor stopped emitting
//   I3  Ollama estimates are regenerated per scan, never aged
//   M2  corrupt last-seen records and prototype keys
//   M3  formatScrapeSummary survives a hand-edited cache
//   M6  rollback failure, metrics mirror after a drop, a stamped cache stays stamped

import { describe, it, expect, afterEach } from 'vitest';
import { createScanRunner, SCRAPE_VERSION } from '../src/scan-runner.js';
import * as metricsModule from '../src/metrics.js';
import { applyScrape, formatScrapeSummary } from '../src/score-store-diff.js';
import type { Cache } from '../src/types.js';
import {
  DAY,
  keys,
  makeRt,
  MODELS_URL,
  profileRecord,
  row,
  stubFetch,
} from './helpers/score-scrape-world.js';

const originalFetch = globalThis.fetch;
const now = new Date('2026-12-21T12:00:00Z');

afterEach(() => {
  globalThis.fetch = originalFetch;
  metricsModule.setCache({ available_models: [] } as any);
});

describe('I1: retained rows do not inflate the shrink denominator', () => {
  it('a scrape that covers every live row is not partial although retained rows double the store', () => {
    const stored = { ...keys('old-', 14), ...keys('new-', 6) };
    // old-* were retained by earlier complete scrapes (absent >= 1); new-* are live
    const lastSeen = Object.fromEntries(
      Object.keys(keys('old-', 14)).map((k) => [k, { at: '2026-12-01T00:00:00Z', absent: 1 }])
    );
    const r = applyScrape(stored, keys('new-', 6), lastSeen, now);
    expect(r.summary.partial).toBe(false);
    expect(r.next).toHaveProperty('old-0'); // still within the window
  });

  it('rows frozen by a partial scrape (absent 0) keep counting, so a repeat of the incident stays partial', () => {
    const stored = keys('a-', 10);
    const first = applyScrape(stored, { 'a-0': 1 }, undefined, now);
    expect(first.summary.partial).toBe(true);
    const second = applyScrape(first.next, { 'a-0': 1 }, first.lastSeen, now);
    expect(second.summary.partial).toBe(true);
  });
});

describe('I2: a SCRAPE_VERSION bump purges rows the fixed extractor stopped emitting', () => {
  it('drops a junk key at once when the cache was scraped under another version', async () => {
    const cache: Cache = {
      gdpval_scores: { a: 1, b: 2, 'junk-key': 580 },
      scrape_version: SCRAPE_VERSION - 1,
      models_cached: new Date().toISOString(),
      openrouter_pricing: {},
    } as any;
    stubFetch(row('a', 10) + row('b', 20));
    await createScanRunner(makeRt(cache)).scan(false);
    expect(cache.gdpval_scores).not.toHaveProperty('junk-key');
  });

  it('a forced scan under the CURRENT version still keeps a missing row', async () => {
    const cache: Cache = {
      gdpval_scores: { a: 1, b: 2, ghost: 3 },
      scrape_version: SCRAPE_VERSION,
      models_cached: new Date().toISOString(),
      openrouter_pricing: {},
    } as any;
    stubFetch(row('a', 10) + row('b', 20));
    await createScanRunner(makeRt(cache)).scan(true);
    expect(cache.gdpval_scores?.ghost).toBe(3);
  });

  it('the shrink guard still protects a version-bump scrape', async () => {
    const cache: Cache = {
      gdpval_scores: keys('s-', 10),
      scrape_version: SCRAPE_VERSION - 1,
      models_cached: new Date().toISOString(),
      openrouter_pricing: {},
    } as any;
    stubFetch(row('s-0', 5));
    await createScanRunner(makeRt(cache)).scan(false);
    for (let i = 1; i < 10; i++) expect(cache.gdpval_scores).toHaveProperty(`s-${i}`);
  });
});

describe('a version bump that cannot be stamped yet purges only once', () => {
  it('keeps a row the second unstamped scrape does not contain', async () => {
    const cache: Cache = {
      gdpval_scores: { a: 1, b: 2, c: 3, 'junk-key': 580 },
      scrape_version: SCRAPE_VERSION - 1,
      models_cached: new Date().toISOString(),
      openrouter_pricing: {},
    } as any;
    // No reasoning inputs on the models page: the version stays unstamped.
    const page = profileRecord('a', 900).replace(/"intelligenceIndex".*"scores":/, '"scores":');
    const runner = createScanRunner(makeRt(cache, () => {}, MODELS_URL));

    stubFetch(row('a', 10) + row('b', 20) + row('c', 30), page);
    await runner.scan(false);
    expect(cache.scrape_version).toBe(SCRAPE_VERSION - 1);
    expect(cache.gdpval_scores).not.toHaveProperty('junk-key');

    stubFetch(row('a', 10) + row('b', 20), page);
    await runner.scan(false);
    expect(cache.gdpval_scores?.c).toBe(30);
  });
});

describe('I3: Ollama estimates are not aged', () => {
  it('removes recorded estimates when a scrape lands, so they cannot shadow real rows', async () => {
    const cache: Cache = {
      gdpval_scores: { a: 1, b: 2, 'qwen3-8-27b': 812 },
      gdpval_estimated: ['qwen3-8-27b'],
      models_cached: new Date().toISOString(),
      openrouter_pricing: {},
    } as any;
    stubFetch(row('a', 10) + row('b', 20));
    await createScanRunner(makeRt(cache)).scan(true);
    expect(cache.gdpval_scores).not.toHaveProperty('qwen3-8-27b');
    expect(cache.gdpval_estimated).toEqual([]);
  });

  it('estimates do not inflate the stored count of the summary', async () => {
    const cache: Cache = {
      gdpval_scores: { a: 1, b: 2, e1: 5, e2: 6 },
      gdpval_estimated: ['e1', 'e2'],
      models_cached: new Date().toISOString(),
      openrouter_pricing: {},
    } as any;
    stubFetch(row('a', 10) + row('b', 20));
    await createScanRunner(makeRt(cache)).scan(true);
    expect(cache.score_scrape_last?.stores.gdpval_scores?.stored).toBe(2);
  });
});

describe('M2: corrupt records and prototype keys', () => {
  it('treats a last-seen record with a non-finite counter or date as missing (fresh clock)', () => {
    const lastSeen: any = { g: { at: 'not-a-date', absent: 'x' } };
    const r = applyScrape({ a: 1, g: 2 }, { a: 1 }, lastSeen, now);
    expect(r.next).toHaveProperty('g');
    expect(r.lastSeen.g).toEqual({ at: now.toISOString(), absent: 1 });
  });

  it('does not treat inherited names as stored or scraped rows', () => {
    const r = applyScrape({ a: 1 }, { a: 1, constructor: 5 } as any, undefined, now);
    expect(r.summary.added).toBe(1);
    const r2 = applyScrape({ a: 1, toString: 2 } as any, { a: 1 }, undefined, now);
    expect(r2.summary.missing).toBe(1);
  });
});

describe('M3: formatScrapeSummary survives a hand-edited cache', () => {
  it('does not throw on a non-string timestamp or a non-numeric count', () => {
    const bad: any = {
      at: 42,
      stores: { gdpval_scores: { stored: 'x', scraped: null, partial: 1 } },
    };
    expect(() => formatScrapeSummary(bad)).not.toThrow();
    expect(() => formatScrapeSummary({ at: 'x', stores: null } as any)).not.toThrow();
  });
});

describe('M6: scan() robustness', () => {
  it('applies the scrape even when the rollback copy cannot be written', async () => {
    const cache: Cache = {
      gdpval_scores: { a: 1, b: 2 },
      models_cached: new Date().toISOString(),
      openrouter_pricing: {},
    } as any;
    stubFetch(row('a', 10) + row('b', 2));
    await createScanRunner(
      makeRt(cache, () => {
        throw new Error('disk full');
      })
    ).scan(true);
    expect(cache.gdpval_scores?.a).toBe(10);
  });

  it('the metrics mirror no longer holds a row the retention dropped', async () => {
    const longAgo = new Date(Date.now() - 31 * DAY).toISOString();
    const cache: Cache = {
      gdpval_scores: { a: 1, b: 2, 'zz-ghost': 3 },
      score_last_seen: { gdpval_scores: { 'zz-ghost': { at: longAgo, absent: 2 } } },
      models_cached: new Date().toISOString(),
      openrouter_pricing: {},
    } as any;
    metricsModule.setCache({ gdpval_scores: { 'zz-ghost': 3 } } as any);
    stubFetch(row('a', 10) + row('b', 20));
    await createScanRunner(makeRt(cache)).scan(true);
    expect(metricsModule.getGdpval()).not.toHaveProperty('zz-ghost');
  });

  it('garbage-collects last-seen records of rows no longer stored', () => {
    const lastSeen = { gone: { at: '2026-01-01T00:00:00Z', absent: 1 } };
    const r = applyScrape({ a: 1 }, { a: 1 }, lastSeen, now);
    expect(r.lastSeen).not.toHaveProperty('gone');
  });

  it('a stamped cache stays stamped under a partial forced scrape', async () => {
    const cache: Cache = {
      gdpval_scores: keys('s-', 10),
      scrape_version: SCRAPE_VERSION,
      models_cached: new Date().toISOString(),
      openrouter_pricing: {},
    } as any;
    stubFetch(row('s-0', 5));
    await createScanRunner(makeRt(cache)).scan(true);
    expect(cache.scrape_version).toBe(SCRAPE_VERSION);
  });
});
