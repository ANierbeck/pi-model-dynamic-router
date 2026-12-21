// test/capability-columns-scan.test.ts
// Pins the scan-level wiring of the capability columns to the AA models page
// (docs/plans/2026-12-21-capability-columns-from-models-page.md, T3a): the
// GDPval page no longer carries the capability fields, so scan() builds the
// profiles from the models-leaderboard page that it already fetches once for
// the id -> slug map. Hermetic: globalThis.fetch is stubbed per URL.

import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createScanRunner, SCRAPE_VERSION } from '../src/scan-runner.js';
import { extractModelsPageRecords } from '../src/aa-models-page.js';
import * as metricsModule from '../src/metrics.js';
import { routerLog, warnLog } from '../src/logger.js';
import { GDPVAL_URL, MODELS_URL, makeRt, row } from './helpers/score-scrape-world.js';
import type { Cache } from '../src/types.js';

vi.mock('../src/logger.ts', async (orig) => {
  const actual = await orig<typeof import('../src/logger.ts')>();
  return { ...actual, debugLog: vi.fn(), routerLog: vi.fn(), warnLog: vi.fn(), errorLog: vi.fn() };
});

const ESCAPED_PAGE = fs.readFileSync(
  path.join(import.meta.dirname, 'fixtures', 'aa-models-page-2026-12-21.txt'),
  'utf8'
);
const records = extractModelsPageRecords(ESCAPED_PAGE.replace(/\\"/g, '"'));

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  metricsModule.setCache({ available_models: [] } as any);
  vi.mocked(routerLog).mockClear();
  vi.mocked(warnLog).mockClear();
});

/** GDPval page WITHOUT capability fields: scores only. */
const GDPVAL_PAGE = row('a', 10) + row('b', 20);

/** `modelsPage`: served as is; a number: that HTTP status; null: network error. */
function stubPages(requests: string[], modelsPage: string | number | null): void {
  globalThis.fetch = ((url: any) => {
    requests.push(String(url));
    if (String(url) === GDPVAL_URL)
      return Promise.resolve(new Response(GDPVAL_PAGE, { status: 200 }));
    if (String(url) === MODELS_URL && typeof modelsPage === 'string')
      return Promise.resolve(new Response(modelsPage, { status: 200 }));
    if (String(url) === MODELS_URL && typeof modelsPage === 'number')
      return Promise.resolve(new Response('', { status: modelsPage }));
    return Promise.reject(new Error('network disabled during test'));
  }) as typeof fetch;
}

const freshCache = (extra: Partial<Cache> = {}): Cache =>
  ({ models_cached: new Date().toISOString(), openrouter_pricing: {}, ...extra }) as any;

describe('scan(): capability profiles come from the models page', () => {
  it('builds the profiles from the models-page fixture while the GDPval page carries none', async () => {
    const cache = freshCache();
    stubPages([], ESCAPED_PAGE);
    await createScanRunner(makeRt(cache, undefined, MODELS_URL)).scan(false);

    // the GDPval part is unaffected
    expect(cache.gdpval_scores?.['name-a']).toBe(10);

    const profiles = cache.capability_profiles ?? {};
    expect(profiles['mistral-5-0-flash']).toBeDefined();
    expect(profiles['mistral-5-0-nano']).toBeDefined();

    // independent expectation: the best briefcase over the slug's variants
    const variants = records.filter((r) => r.slug === 'claude-sonnet-5-5');
    expect(variants.length).toBeGreaterThan(1);
    const best = Math.max(...variants.map((r) => r.scores['aa-briefcase'] ?? 0));
    expect(best).toBeGreaterThan(0);
    expect(profiles['claude-sonnet-5-5']?.briefcase).toBe(best);
  });

  it('keeps stored profiles and still applies the GDPval scores when the models page fails', async () => {
    const stored = { 'kept-model': { briefcase: 1111, reasoning: 5 } };
    const cache = freshCache({ capability_profiles: stored } as any);
    stubPages([], 500);
    await createScanRunner(makeRt(cache, undefined, MODELS_URL)).scan(false);

    expect(cache.capability_profiles).toEqual(stored);
    expect(cache.gdpval_scores?.['name-a']).toBe(10);
    const lines = vi.mocked(routerLog).mock.calls.map((c) => String(c[0]));
    expect(
      lines.some(
        (l) => /No capability profiles extracted/.test(l) && /leaderboard_models_url/.test(l)
      )
    ).toBe(true);
  });

  it('asks the models page exactly once per scan', async () => {
    const requests: string[] = [];
    stubPages(requests, ESCAPED_PAGE);
    await createScanRunner(makeRt(freshCache(), undefined, MODELS_URL)).scan(false);
    expect(requests.filter((u) => u === MODELS_URL)).toHaveLength(1);
    expect(requests.filter((u) => u === GDPVAL_URL)).toHaveLength(1);
  });
});

/** Warn-level lines about a stale capability column (visible at the shipped log level). */
const driftWarnings = (): string[] =>
  vi
    .mocked(warnLog)
    .mock.calls.map((c) => String(c[0]))
    .filter((l) => /Capability column "/.test(l));

describe('scan(): the capability drift alarm (T4)', () => {
  it('a healthy scrape stores a fresh fill state for every column and warns about none', async () => {
    const cache = freshCache();
    stubPages([], ESCAPED_PAGE);
    await createScanRunner(makeRt(cache, undefined, MODELS_URL)).scan(true);

    const fill = cache.capability_column_fill;
    expect(fill).toBeDefined();
    for (const col of ['briefcase', 'coding', 'reasoning'] as const) {
      expect(fill?.[col].stale).toBe(false);
      expect(fill?.[col].count).toBeGreaterThan(0);
      expect(fill?.[col].last_good_at).not.toBeNull();
    }
    expect(driftWarnings()).toEqual([]);
  });

  it('an unreachable models page after a good scrape keeps the profiles, marks every column stale and warns', async () => {
    const cache = freshCache();
    stubPages([], ESCAPED_PAGE);
    await createScanRunner(makeRt(cache, undefined, MODELS_URL)).scan(true);
    const good = structuredClone(cache.capability_column_fill);
    const goodProfiles = structuredClone(cache.capability_profiles);
    expect(driftWarnings()).toEqual([]); // positive control: the good scrape is silent

    stubPages([], 500);
    await createScanRunner(makeRt(cache, undefined, MODELS_URL)).scan(true);

    expect(cache.capability_profiles).toEqual(goodProfiles);
    for (const col of ['briefcase', 'coding', 'reasoning'] as const) {
      expect(cache.capability_column_fill?.[col]).toEqual({ ...good?.[col], stale: true });
    }
    const warnings = driftWarnings();
    expect(warnings).toHaveLength(3);
    for (const col of ['briefcase', 'coding', 'reasoning'])
      expect(warnings.some((w) => w.includes(`"${col}"`))).toBe(true);
  });

  it('a scan that does not scrape leaves the fill state untouched', async () => {
    const state = {
      briefcase: { count: 7, last_good_at: '2026-12-01T00:00:00.000Z', stale: false },
      coding: { count: 0, last_good_at: null, stale: true },
      reasoning: { count: 7, last_good_at: '2026-12-01T00:00:00.000Z', stale: false },
    };
    const cache = freshCache({
      gdpval_scraped: true,
      scrape_version: SCRAPE_VERSION,
      capability_column_fill: structuredClone(state),
    });
    stubPages([], 500);
    await createScanRunner(makeRt(cache, undefined, MODELS_URL)).scan(false);
    expect(cache.capability_column_fill).toEqual(state);
    expect(driftWarnings()).toEqual([]);
  });
});
