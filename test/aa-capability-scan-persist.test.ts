// test/aa-capability-scan-persist.test.ts
// Guards the scan()-level persistence semantics of the AA capability
// profiles (Sourcery PR #69 review round, 2026-10-13), red-first:
//
//   1. Originally REPLACE, not merge: a model the latest scrape DROPPED must
//      not linger with stale capability scores. Superseded 2026-12-21
//      (docs/plans/2026-12-21-score-store-retention.md): a replace let one
//      shrunken payload wipe the stores, so a dropped model is now kept
//      until it has aged out (test/score-store-retention.test.ts pins the
//      aging); fresh values still overwrite at once.
//   2. scrape_version is stamped only when the capability extraction (from
//      the models page since 2026-12-21) produced profiles: gdpval scores parsing while capabilities come
//      back empty must NOT pin empty capability data for the cache TTL —
//      leaving scrape_version unstamped makes needsGdpvalScrape retry the
//      whole scrape on the next scan instead.
//
// The scan runner is driven directly (createScanRunner) with globalThis.fetch
// stubbed per-URL — the same hermetic pattern as the adr-0021 tests. The
// inventory block is skipped via a fresh models_cached timestamp; the
// classifier probes no-op on an empty sessionCtx.

import { describe, it, expect, afterEach } from 'vitest';
import { createScanRunner, SCRAPE_VERSION } from '../src/scan-runner.js';
import * as metricsModule from '../src/metrics.js';
import type { Cache } from '../src/types.js';
import {
  MODELS_URL,
  makeRt as makeScanRt,
  modelsPagePayload,
  stubFetch,
} from './helpers/score-scrape-world.js';

const originalFetch = globalThis.fetch;

// The capability profiles come from the models page (capability columns T3a):
// every scan here has the models page switched on.
const makeRt = (cache: Cache) => makeScanRt(cache, undefined, MODELS_URL);

// Minimal Format-A gdpval entry (scores parse, no capability records).
const SCORES_ONLY_HTML =
  '{"label":"Test Model","gdpvalAaElo":[{"@type":"PropertyValue","name":"mid","value":1234.5}],"detailsUrl":"/models/test-model"}';

// One models-page record with only the briefcase score for the live slug (no
// reasoning inputs, so no reasoning blend).
const BRIEFCASE_ONLY_PAGE =
  '{"id":"11111111-1111-1111-1111-111111111111","release":{"slug":"live-model","name":"Live Model"},"name":"Live Model (Max)","shortName":"LM","suffix":"Max","deprecated":false,"scores":{"aa-briefcase":1500.5}}';

// A readable models page (it has an id record) whose models carry no capability score.
const NO_CAPABILITY_PAGE =
  '{"id":"22222222-2222-2222-2222-222222222222","release":{"slug":"bare-model","name":"Bare Model"},"name":"Bare Model","shortName":"BM","suffix":null,"deprecated":false,"scores":{}}';

afterEach(() => {
  globalThis.fetch = originalFetch;
  metricsModule.setCache({ available_models: [] } as any);
});

describe('scan() capability persistence (PR #69 round)', () => {
  it('applies the fresh extraction and keeps a dropped model until it ages out', async () => {
    const cache: Cache = {
      // ghost-model is ABSENT from the fresh payload — kept on its first
      // absent scrape, with its absence counted.
      capability_profiles: { 'ghost-model': { briefcase: 9999, coding: 9999 } },
      models_cached: new Date().toISOString(),
      openrouter_pricing: {},
    } as any;
    stubFetch(SCORES_ONLY_HTML, BRIEFCASE_ONLY_PAGE);
    await createScanRunner(makeRt(cache)).scan(false);
    expect(cache.capability_profiles).toEqual({
      'ghost-model': { briefcase: 9999, coding: 9999 },
      'live-model': { briefcase: 1500.5 },
    });
    expect(cache.score_last_seen?.capability_profiles?.['ghost-model']?.absent).toBe(1);
  });

  it('does NOT stamp scrape_version when the capability extraction is empty (retry instead of pinning)', async () => {
    const cache: Cache = {
      // No capability_profiles yet; SCORES_ONLY_HTML yields gdpval scores
      // but zero profiles.
      models_cached: new Date().toISOString(),
      openrouter_pricing: {},
    } as any;
    stubFetch(SCORES_ONLY_HTML, NO_CAPABILITY_PAGE);
    await createScanRunner(makeRt(cache)).scan(false);
    expect(cache.capability_profiles).toBeUndefined();
    // The scrape ran and the scores landed...
    expect(cache.gdpval_scraped).toBe(true);
    expect(cache.gdpval_scores?.['test-model']).toBe(1234.5);
    // ...but the version must stay unstamped so the NEXT scan retries the
    // scrape (needsGdpvalScrape: scrape_version !== SCRAPE_VERSION).
    expect(cache.scrape_version).toBeUndefined();
  });
});

// ── PR #80 round (Sourcery) ────────────────────────────────────────────────

// The same record with the three reasoning inputs: (50 + 40 + 100 * 0.6) / 3.
const REASONING_PAGE = modelsPagePayload([['live-model', 1500.5]]);

describe('scan() freshness needs the reasoning column (PR #80 round)', () => {
  // Profiles that carry only briefcase/coding would stamp SCRAPE_VERSION 4
  // and pin a cache WITHOUT reasoning values for the whole TTL: planning's
  // gates would stand down and it would rank on the fallback until a forced
  // scan. Unstamped, the next scan retries.
  it('briefcase-only profiles do not stamp scrape_version', async () => {
    const cache: Cache = { models_cached: new Date().toISOString(), openrouter_pricing: {} } as any;
    stubFetch(SCORES_ONLY_HTML, BRIEFCASE_ONLY_PAGE);
    await createScanRunner(makeRt(cache)).scan(false);
    expect(cache.capability_profiles?.['live-model']).toEqual({ briefcase: 1500.5 });
    expect(cache.scrape_version).toBeUndefined();
  });

  it('a profile with a reasoning blend stamps scrape_version', async () => {
    const cache: Cache = { models_cached: new Date().toISOString(), openrouter_pricing: {} } as any;
    stubFetch(SCORES_ONLY_HTML, REASONING_PAGE);
    await createScanRunner(makeRt(cache)).scan(false);
    expect(cache.capability_profiles?.['live-model']?.reasoning).toBeCloseTo(50, 5); // (50 + 40 + 60) / 3
    expect(cache.scrape_version).toBe(SCRAPE_VERSION);
  });
});
