// test/planning-blend-column.test.ts
// The `reasoning` capability column: planning ranks by a blend of three AA
// columns that together describe "think hard about a problem" — the
// Intelligence Index (composite), Omniscience (knowledge accuracy net of
// hallucination) and HLE Diamond (hardest questions). Owner decision
// 2026-10-31: equal thirds, HLE Diamond (not plain HLE), a model missing one
// of the three gets NO blend (missing data beats wrong data, Sourcery PR #69).
// The blend formula itself is pinned in test/capability-columns.test.ts; this
// file covers the column helpers, the ranking and the shipped config.
//
// Why a new column instead of the Briefcase Elo planning used before: on the
// 2026-10-31 scrape Briefcase put Sonnet 5.5 (1813.57) ahead of Opus 5.5
// (1800.51) while Omniscience (30.5 vs 48.1) and HLE Diamond (0.533 vs 0.679)
// say the opposite — and planning is the depth tier. Values below are cut from
// that scrape.

import { describe, it, expect, beforeAll } from 'vitest';
import { Router as RoutingRouter } from '../src/routing.js';
import * as metricsModule from '../src/metrics.js';
import { describeBestMethod } from '../src/rank-explain.js';
import { isCapabilityColumn, CAPABILITY_COLUMNS } from '../src/types.js';
import { readFileSync } from 'node:fs';

describe('column helpers', () => {
  it('reasoning is a capability column next to briefcase and coding', () => {
    expect([...CAPABILITY_COLUMNS].sort()).toEqual(['briefcase', 'coding', 'reasoning']);
    expect(isCapabilityColumn('reasoning')).toBe(true);
    expect(isCapabilityColumn('gdpval')).toBe(false);
    expect(isCapabilityColumn(undefined)).toBe(false);
  });

  it('describeBestMethod names the real sort key', () => {
    expect(describeBestMethod('reasoning', 0.05)).toBe('best by reasoning · 5% window');
  });
});

// ── Ranking: the column must be able to reverse Briefcase's pick ──────────

const CONFIG = {
  model_groups: {
    planning: { method: 'best', min_gdpval: 1700, score_by: 'reasoning', fallback_groups: [] },
  },
  model_metrics: {
    'claude-bridge/claude-opus-5-5': {
      cost_per_m: 2.0e-6,
      throughput_tps: 100,
      avg_latency_ms: 1000,
    },
    'claude-bridge/claude-sonnet-5-5': {
      cost_per_m: 1.5e-6,
      throughput_tps: 100,
      avg_latency_ms: 1000,
    },
    'claude-bridge/claude-haiku-5-5': {
      cost_per_m: 1.0e-6,
      throughput_tps: 100,
      avg_latency_ms: 1000,
    },
  },
  providers: {},
  gdpval_builtin: { 'claude-opus-5-5': 1900, 'claude-sonnet-5-5': 1844, 'claude-haiku-5-5': 1720 },
  best_quality_window: 0.05,
} as any;

const PROFILES = {
  'claude-opus-5-5': { briefcase: 1800.51, reasoning: 56.02 },
  // Sonnet is CHEAPER and ahead on Briefcase: only the reasoning column can
  // put Opus first (fixture values: 56.02 vs 46.6 is far outside the 5 % window).
  'claude-sonnet-5-5': { briefcase: 1813.57, reasoning: 46.6 },
  // Haiku has no reasoning value: it must rank after every profiled model.
  'claude-haiku-5-5': { briefcase: 1575.9 },
};

describe('ranking by the reasoning column', () => {
  let router: any;
  beforeAll(() => {
    metricsModule.setConfig(CONFIG);
    metricsModule.setCache({ available_models: [], capability_profiles: PROFILES } as any);
    metricsModule.setModelRegistry({ find: () => undefined } as any);
    router = new RoutingRouter(
      CONFIG,
      { available_models: [], capability_profiles: PROFILES } as any,
      new Map()
    );
  });

  it('lookupCapability resolves the column; absent is null, never 0', () => {
    expect(metricsModule.lookupCapability('claude-bridge/claude-opus-5-5', 'reasoning')).toBe(
      56.02
    );
    expect(
      metricsModule.lookupCapability('claude-bridge/claude-haiku-5-5', 'reasoning')
    ).toBeNull();
  });

  it('calculateScore uses the column when present and the GDPval fallback when not', () => {
    expect(metricsModule.calculateScore('claude-bridge/claude-opus-5-5', 'reasoning')).toBe(56.02);
    expect(metricsModule.calculateScore('claude-bridge/claude-haiku-5-5', 'reasoning')).toBe(1720);
  });

  it('puts Opus ahead of the cheaper Sonnet — the opposite of the Briefcase order', () => {
    const refs = ['claude-bridge/claude-sonnet-5-5', 'claude-bridge/claude-opus-5-5'];
    expect(router.sortBy(refs, 'best', 'reasoning')[0]).toBe('claude-bridge/claude-opus-5-5');
    expect(router.sortBy(refs, 'best', 'briefcase')[0]).toBe('claude-bridge/claude-sonnet-5-5');
  });

  it('ranks a model without the column after every profiled one', () => {
    const sorted = router.sortBy(
      [
        'claude-bridge/claude-haiku-5-5',
        'claude-bridge/claude-sonnet-5-5',
        'claude-bridge/claude-opus-5-5',
      ],
      'best',
      'reasoning'
    );
    expect(sorted).toEqual([
      'claude-bridge/claude-opus-5-5',
      'claude-bridge/claude-sonnet-5-5',
      'claude-bridge/claude-haiku-5-5',
    ]);
  });

  it('resolveGroup threads score_by end to end: planning picks Opus', () => {
    const cache = {
      available_models: [
        { provider: 'claude-bridge', id: 'claude-opus-5-5' },
        { provider: 'claude-bridge', id: 'claude-sonnet-5-5' },
      ] as any,
      capability_profiles: PROFILES,
    } as any;
    const r = new RoutingRouter(CONFIG, cache, new Map());
    expect(r.resolve('planning')?.selected).toBe('claude-bridge/claude-opus-5-5');
  });
});

// ── Shipped defaults ──────────────────────────────────────────────────────

describe('shipped config: planning reasons, design stays on Briefcase', () => {
  const cfg = JSON.parse(readFileSync(new URL('../router-config.json', import.meta.url), 'utf8'));

  it('planning scores by reasoning and drops models that have no such value', () => {
    expect(cfg.model_groups.planning.score_by).toBe('reasoning');
    expect(cfg.model_groups.planning.require_score_column).toBe(true);
  });

  it('design keeps Briefcase and does not filter on it (owner decision 2026-10-31)', () => {
    expect(cfg.model_groups.design.score_by).toBe('briefcase');
    expect(cfg.model_groups.design.require_score_column).toBeUndefined();
  });

  it('planning also has a floor on the reasoning column itself (owner decision 2026-10-31)', () => {
    // 35 sits in the gap of the 2026-10-31 scrape: Muse Wonder 35.8 above,
    // Grok 4.7 29.6, DeepSeek V4.1 Flash 19.6 and GLM-5.3 18.5 below. GDPval
    // alone admitted the Flash model (1746) although its blend ranks it last.
    expect(cfg.model_groups.planning.min_score).toBe(35);
    expect(cfg.model_groups.design.min_score).toBeUndefined();
  });

  it('planning has no GDPval floor since 2026-11-15 (the reasoning column decides)', () => {
    // Owner decision 2026-11-15: the best reasoning model (70.5) sat at GDPval
    // 1546 and was excluded by the 1700 floor, not by the ranking. The column
    // order (design → briefcase, planning → reasoning) is unchanged.
    expect(cfg.model_groups.planning.min_gdpval).toBeUndefined();
    expect(cfg.model_groups.planning.score_by).toBe('reasoning');
    expect(cfg.model_groups.planning.require_score_column).toBe(true);
  });
});
