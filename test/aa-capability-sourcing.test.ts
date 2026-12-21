// test/aa-capability-sourcing.test.ts
// Guards the capability column lookup and the task-type-aware scoring
// (ADR-0023 round 2, docs/plans/2026-10-04-aa-multi-benchmark-sourcing.md):
// lookupCapability over the persisted profiles, calculateScore / sortBy with
// Group.score_by, and the shipped config wiring.
//
// The profiles themselves are built from the AA models page by
// buildCapabilityProfiles (test/capability-columns.test.ts, scan wiring in
// test/capability-columns-scan.test.ts); the GDPval-page extractor these tests
// once covered is gone.

import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { Router as RoutingRouter } from '../src/routing.js';
import * as metricsModule from '../src/metrics.js';
import type { Cache } from '../src/types.js';

describe('lookupCapability (metrics.ts)', () => {
  beforeEach(() => {
    metricsModule.setConfig({
      model_groups: {},
      model_metrics: {
        'mistral/zai-glm-5-3': { cost_per_m: 1.4, throughput_tps: 60, avg_latency_ms: 1200 },
      },
      providers: {},
      gdpval_builtin: { 'zai-glm-5-3': 1644 },
    } as any);
    const cache: Cache = {
      available_models: [],
      capability_profiles: {
        'zai-glm-5-3': { briefcase: 1700.5, coding: 2130 },
      },
    } as any;
    metricsModule.setCache(cache);
  });

  it('resolves a ref → slug → profile column', () => {
    expect(metricsModule.lookupCapability('mistral/zai-glm-5-3', 'briefcase')).toBe(1700.5);
    expect(metricsModule.lookupCapability('mistral/zai-glm-5-3', 'coding')).toBe(2130);
  });

  it('absent column returns null (NOT 0 — null is the gdpval-fallback signal)', () => {
    const other = {
      available_models: [],
      capability_profiles: { 'zai-glm-5-3': { briefcase: 1 } },
    } as any;
    metricsModule.setCache(other);
    expect(metricsModule.lookupCapability('mistral/zai-glm-5-3', 'coding')).toBeNull();
  });

  it('unknown ref/profile returns null', () => {
    expect(metricsModule.lookupCapability('mistral/never-heard-of', 'briefcase')).toBeNull();
  });
});

// ── Task 4: task-type-aware scoring (calculateScore + Group.score_by) ─────
//
// Fixtures mirror production shapes from the 2026-10-04 scan cache.
// The critical distinction to make PROVABLE: the column must be able to
// REVERSE an ordering that gdpval (+ window cost tiebreak) would produce
// the other way around — otherwise the column looks decorative.

const TASK4_CONFIG = {
  model_groups: {
    planning: { method: 'best', min_gdpval: 1700, score_by: 'briefcase', fallback_groups: [] },
    tactical: { method: 'best', min_gdpval: 600, score_by: 'coding', fallback_groups: [] },
    legacy: { method: 'best', min_gdpval: 600, fallback_groups: [] },
  },
  model_metrics: {
    // Sunk-cost subscription pricing: opus slightly CHEAPER in effCost than
    // sonnet here, so under gdpval-only ranking the window would pick opus —
    // the briefcase column must be what flips it to sonnet.
    'claude-bridge/claude-opus-5-5': {
      cost_per_m: 1.5e-6,
      throughput_tps: 100,
      avg_latency_ms: 1000,
    },
    'claude-bridge/claude-sonnet-5-5': {
      cost_per_m: 2.0e-6,
      throughput_tps: 100,
      avg_latency_ms: 1000,
    },
    'mistral/zai-glm-5-3': { cost_per_m: 1.4, throughput_tps: 60, avg_latency_ms: 1200 },
    'mistral/mistral-medium-3.5': { cost_per_m: 0.4, throughput_tps: 80, avg_latency_ms: 900 },
  },
  providers: {},
  gdpval_builtin: {
    'claude-opus-5-5': 1900,
    'claude-sonnet-5-5': 1844,
    'zai-glm-5-3': 1644,
    'mistral-medium-3.5': 933,
  },
  best_quality_window: 0.05,
} as any;

const TASK4_PROFILES = {
  // briefcase: sonnet clearly ahead AND opus outside the 5% window on the
  // column scale (1824 floor) — unambiguous column ordering.
  'claude-sonnet-5-5': { briefcase: 1920 },
  'claude-opus-5-5': { briefcase: 1810 },
  // coding: medium (0.4 $/M, cheap) ahead of glm — the column can beat the
  // expensive tank within the equivalence window.
  'zai-glm-5-3': { coding: 2130 },
  'mistral-medium-3.5': { coding: 2200 },
};

describe('task-type-aware scoring (score_by threading)', () => {
  let router: any;
  beforeAll(() => {
    metricsModule.setConfig(TASK4_CONFIG);
    metricsModule.setCache({ available_models: [], capability_profiles: TASK4_PROFILES } as any);
    metricsModule.setModelRegistry({ find: () => undefined } as any);
    router = new RoutingRouter(
      TASK4_CONFIG,
      { available_models: [], capability_profiles: TASK4_PROFILES } as any,
      new Map()
    );
  });

  it('calculateScore uses the column when present', () => {
    expect(metricsModule.calculateScore('claude-bridge/claude-sonnet-5-5', 'briefcase')).toBe(1920);
    expect(metricsModule.calculateScore('mistral/mistral-medium-3.5', 'coding')).toBe(2200);
  });

  it('calculateScore falls back to gdpval when the column is absent for the model', () => {
    // glm-5-3 has NO briefcase in its profile → gdpval 1644
    expect(metricsModule.calculateScore('mistral/zai-glm-5-3', 'briefcase')).toBe(1644);
    // no column at all → gdpval (pre-round behavior)
    expect(metricsModule.calculateScore('claude-bridge/claude-opus-5-5')).toBe(1900);
    expect(metricsModule.calculateScore('claude-bridge/claude-opus-5-5', 'gdpval')).toBe(1900);
  });

  it("sortBy('best', 'briefcase') ranks by the column — reversing gdpval's pick", () => {
    // gdpval+window would pick opus (cheaper effCost within the 5% window);
    // the briefcase column (1920 vs 1810, outside the window) picks sonnet.
    const sorted = router.sortBy(
      ['claude-bridge/claude-opus-5-5', 'claude-bridge/claude-sonnet-5-5'],
      'best',
      'briefcase'
    );
    expect(sorted[0]).toBe('claude-bridge/claude-sonnet-5-5');
    expect(sorted[1]).toBe('claude-bridge/claude-opus-5-5');
  });

  it("sortBy('best', 'coding') lets the cheap model win within the column window", () => {
    const sorted = router.sortBy(
      ['mistral/zai-glm-5-3', 'mistral/mistral-medium-3.5'],
      'best',
      'coding'
    );
    expect(sorted[0]).toBe('mistral/mistral-medium-3.5');
  });

  it('score_by absent → pure gdpval ordering (regression pin, pre-round behavior)', () => {
    // legacy group: no score_by → sortBy without a column → opus first (gdpval max)
    const sorted = router.sortBy(
      ['claude-bridge/claude-opus-5-5', 'claude-bridge/claude-sonnet-5-5'],
      'best',
      'gdpval'
    );
    expect(sorted[0]).toBe('claude-bridge/claude-opus-5-5');
  });

  it('resolveGroup threads g.score_by end-to-end (planning → briefcase ordering)', () => {
    const cache = {
      available_models: [
        { provider: 'claude-bridge', id: 'claude-opus-5-5' },
        { provider: 'claude-bridge', id: 'claude-sonnet-5-5' },
        { provider: 'mistral', id: 'zai-glm-5-3' },
      ] as any,
      capability_profiles: TASK4_PROFILES,
    } as any;
    const r = new RoutingRouter(TASK4_CONFIG, cache, new Map());
    const res = r.resolve('planning');
    // Floor stays on GDPval: glm (1644 < 1700) is EXCLUDED even though its
    // briefcase would qualify — floors gate, columns only order.
    expect(res?.candidates).not.toContain('mistral/zai-glm-5-3');
    expect(res?.selected).toBe('claude-bridge/claude-sonnet-5-5');
  });

  it('floors remain GDPval-only: a model passing the column but failing the floor is still excluded', () => {
    const cache = {
      available_models: [{ provider: 'mistral', id: 'zai-glm-5-3' }] as any,
      capability_profiles: { 'zai-glm-5-3': { briefcase: 2100 } },
    } as any;
    const r = new RoutingRouter(TASK4_CONFIG, cache, new Map());
    // briefcase 2100 would rank anywhere — the gdpval floor 1700 excludes it.
    expect(r.resolve('planning')).toBeNull();
  });
});

// ── Config wiring (router-config.json ships the columns) ──────────────────

describe('shipped config wiring', () => {
  it('router-config.json: design scores by briefcase, planning by reasoning (2026-10-31), code_complex by coding', () => {
    const cfg = JSON.parse(readFileSyncConfig());
    expect(cfg.model_groups.planning.score_by).toBe('reasoning');
    expect(cfg.model_groups.design.score_by).toBe('briefcase');
    expect(cfg.model_groups.code_complex.score_by).toBe('coding');
  });

  it('standard and simple keep gdpval (no score_by — column never leaks downward)', () => {
    const cfg = JSON.parse(readFileSyncConfig());
    expect(cfg.model_groups.standard.score_by ?? 'gdpval').toBe('gdpval');
    expect(cfg.model_groups.simple.score_by ?? 'gdpval').toBe('gdpval');
  });
});

function readFileSyncConfig(): string {
  return readFileSync(new URL('../router-config.json', import.meta.url), 'utf8');
}
