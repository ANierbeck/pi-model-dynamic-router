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
import {
  GDPVAL_URL,
  MODELS_URL,
  makeRt,
  modelsPagePayload,
  row,
} from './helpers/score-scrape-world.js';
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

describe('scan(): a stale column keeps its stored values per row', () => {
  const SLUG = 'claude-sonnet-5-5';
  /** The fixture page with the briefcase evaluation renamed: that column stops arriving. */
  const RENAMED_PAGE = ESCAPED_PAGE.replaceAll('aa-briefcase', 'aa-briefcase-renamed');
  const scanTwice = async (cache: Cache, page: string): Promise<void> => {
    stubPages([], page);
    await createScanRunner(makeRt(cache, undefined, MODELS_URL)).scan(true);
  };

  it('a renamed column keeps the stored briefcase while coding and reasoning take the fresh values', async () => {
    const cache = freshCache();
    await scanTwice(cache, ESCAPED_PAGE);
    const fresh = structuredClone(cache.capability_profiles?.[SLUG]);
    expect(fresh?.briefcase).toBeGreaterThan(0); // positive control: the good page fills it
    cache.capability_profiles![SLUG] = { briefcase: 7777, coding: 1, reasoning: 2 };
    vi.mocked(warnLog).mockClear();

    await scanTwice(cache, RENAMED_PAGE);

    expect(cache.capability_profiles?.[SLUG]).toEqual({
      briefcase: 7777,
      coding: fresh?.coding,
      reasoning: fresh?.reasoning,
    });
    const warnings = driftWarnings();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"briefcase"');
    expect(cache.capability_column_fill?.briefcase.stale).toBe(true);
    expect(cache.capability_column_fill?.coding.stale).toBe(false);
    expect(cache.capability_column_fill?.reasoning.stale).toBe(false);
  });

  it('a column that arrives for fewer than half of the slugs leaves the other rows their stored value', async () => {
    const slugs = ['alpha-one', 'beta-two', 'gamma-three', 'delta-four'];
    const cache = freshCache();
    await scanTwice(cache, modelsPagePayload(slugs.map((s, i) => [s, 1000 + i])));
    const stored = Object.fromEntries(
      slugs.map((s) => [s, cache.capability_profiles?.[s]?.briefcase])
    );
    expect(Object.values(stored)).toEqual([1000, 1001, 1002, 1003]); // positive control

    // only alpha-one still carries aa-briefcase (1 of 4 < half), with a new value
    const page = modelsPagePayload(slugs.map((s) => [s, 5000])).replace(
      /("slug":"(?!alpha-one)[a-z-]+"[^]*?)"aa-briefcase":5000,?/g,
      '$1'
    );
    vi.mocked(warnLog).mockClear();
    await scanTwice(cache, page);

    expect(cache.capability_profiles?.['alpha-one']?.briefcase).toBe(5000);
    for (const s of slugs.slice(1)) {
      expect(cache.capability_profiles?.[s]?.briefcase).toBe(stored[s]);
    }
    expect(driftWarnings().filter((w) => w.includes('"briefcase"'))).toHaveLength(1);
    expect(cache.capability_column_fill?.briefcase.stale).toBe(true);
  });

  it('a column that recovers takes the fresh value again and is no longer stale', async () => {
    const cache = freshCache();
    await scanTwice(cache, ESCAPED_PAGE);
    const fresh = cache.capability_profiles?.[SLUG]?.briefcase;
    await scanTwice(cache, RENAMED_PAGE);
    expect(cache.capability_column_fill?.briefcase.stale).toBe(true);
    cache.capability_profiles![SLUG] = { ...cache.capability_profiles![SLUG]!, briefcase: 7777 };

    await scanTwice(cache, ESCAPED_PAGE);

    expect(cache.capability_profiles?.[SLUG]?.briefcase).toBe(fresh);
    expect(cache.capability_column_fill?.briefcase.stale).toBe(false);
  });
});

describe('scan(): carried values do not count as a fresh scrape', () => {
  it('keeps the stored reasoning but leaves the scrape version unstamped when the reasoning inputs vanish', async () => {
    const slugs = ['alpha-one', 'beta-two'];
    const page = modelsPagePayload(slugs.map((s, i) => [s, 1000 + i]));
    const cache = freshCache();
    stubPages([], page);
    await createScanRunner(makeRt(cache, undefined, MODELS_URL)).scan(true);
    const storedReasoning = slugs.map((s) => cache.capability_profiles?.[s]?.reasoning);
    expect(cache.scrape_version).toBe(SCRAPE_VERSION); // positive control: the full page stamps
    expect(storedReasoning.every((v) => typeof v === 'number')).toBe(true);

    cache.scrape_version = SCRAPE_VERSION - 1;
    // briefcase and coding still arrive; the reasoning input hle-diamond is renamed
    stubPages([], page.replaceAll('hle-diamond', 'hle-diamond-renamed'));
    await createScanRunner(makeRt(cache, undefined, MODELS_URL)).scan(true);

    expect(cache.capability_column_fill?.reasoning.stale).toBe(true);
    expect(slugs.map((s) => cache.capability_profiles?.[s]?.reasoning)).toEqual(storedReasoning);
    expect(slugs.map((s) => cache.capability_profiles?.[s]?.briefcase)).toEqual([1000, 1001]);
    expect(cache.scrape_version).toBe(SCRAPE_VERSION - 1);
  });
});

describe('scan(): a deliberately unset leaderboard_models_url is not a failure', () => {
  it('writes no drift state, warns about no column and still stamps the scrape', async () => {
    const cache = freshCache();
    stubPages([], ESCAPED_PAGE);
    await createScanRunner(makeRt(cache, undefined, undefined)).scan(true);

    expect(cache.gdpval_scores?.['name-a']).toBe(10);
    expect(cache.capability_column_fill).toBeUndefined();
    expect(driftWarnings()).toEqual([]);
    expect(cache.scrape_version).toBe(SCRAPE_VERSION);
  });

  it('an unreachable URL still counts as a failure: stale columns, warnings, no stamp', async () => {
    const cache = freshCache();
    stubPages([], null);
    await createScanRunner(makeRt(cache, undefined, MODELS_URL)).scan(true);

    expect(cache.capability_column_fill?.briefcase.stale).toBe(true);
    expect(driftWarnings()).toHaveLength(3);
    expect(cache.scrape_version).toBeUndefined();
  });
});
