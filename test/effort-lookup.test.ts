// test/effort-lookup.test.ts
// The level-aware lookups (docs/adr/0038-effort-level-as-scoring-dimension.md,
// docs/adr/0039-effort-levels-in-separate-stores.md; plan step d): the value
// of the turn's effective level, the nearest lower measured level otherwise,
// and the plain value for a family without level entries.

import { describe, it, expect, beforeEach } from 'vitest';
import * as metrics from '../src/metrics.js';
import type { Cache, Config } from '../src/types.js';

const PLAIN = { alpha: 1838, beta: 1400, gamma: 1300 };

function world(over: Partial<Cache> = {}, builtin?: Record<string, number>): void {
  metrics.setGdpval(PLAIN);
  metrics.setConfig({
    model_groups: {},
    model_metrics: {},
    providers: {},
    ...(builtin ? { gdpval_builtin: builtin } : {}),
  } as unknown as Config);
  metrics.setCache({
    available_models: [],
    gdpval_scores: { ...PLAIN },
    capability_profiles: {
      alpha: { briefcase: 1804, coding: 1954, reasoning: 45 },
      gamma: { briefcase: 1400 },
    },
    gdpval_levels: {
      'alpha@low': 1185,
      'alpha@medium': 1500,
      'alpha@max': 1838,
      'gamma@off': 900, // the Non-reasoning row of a family whose plain key is the Reasoning row
    },
    capability_levels: {
      'alpha@low': { briefcase: 1268, coding: 606 },
      'alpha@max': { briefcase: 1804, coding: 1954, reasoning: 45 },
      'gamma@off': { briefcase: 1000 },
    },
    ...over,
  } as Cache);
}

beforeEach(() => world());

describe('lookupGdpAt', () => {
  it('returns the variant at the effective level', () => {
    expect(metrics.lookupGdpAt('p/alpha', 'low')).toBe(1185);
    expect(metrics.lookupGdpAt('p/alpha', 'max')).toBe(1838);
  });

  it('uses the nearest LOWER measured level when the level has no entry', () => {
    expect(metrics.lookupGdpAt('p/alpha', 'xhigh')).toBe(1500); // medium, not max
    expect(metrics.lookupGdpAt('p/alpha', 'minimal')).toBe(1185); // none lower: low
  });

  it('an unknown level is the plain lookup', () => {
    expect(metrics.lookupGdpAt('p/alpha', null)).toBe(metrics.lookupGdp('p/alpha'));
    expect(metrics.lookupGdpAt('p/alpha', null)).toBe(1838);
  });

  it('a family without level entries keeps its plain value at every level', () => {
    expect(metrics.lookupGdpAt('p/beta', 'low')).toBe(1400);
    expect(metrics.lookupGdpAt('p/beta', 'max')).toBe(1400);
  });

  it('an unresolvable model is null', () => {
    expect(metrics.lookupGdpAt('p/zzz-unknown-model', 'low')).toBeNull();
  });

  it('a Non-reasoning row answers only at off, never for a level with reasoning on', () => {
    // gamma: plain key = the Reasoning row (1300), gamma@off = Non-reasoning (900)
    expect(metrics.lookupGdpAt('p/gamma', 'off')).toBe(900);
    expect(metrics.lookupGdpAt('p/gamma', 'high')).toBe(1300);
    expect(metrics.lookupGdpAt('p/gamma', 'low')).toBe(1300);
  });

  it('a model the model map excludes stays excluded at every level', () => {
    metrics.setModelMap({ 'p/alpha': null }, []);
    try {
      expect(metrics.lookupGdpAt('p/alpha', 'low')).toBeNull();
      expect(metrics.lookupCapabilityAt('p/alpha', 'coding', 'low')).toBeNull();
    } finally {
      metrics.setModelMap({}, []);
    }
  });

  it('a manual gdpval_builtin override beats the level data', () => {
    world({}, { alpha: 1000 });
    expect(metrics.lookupGdpAt('p/alpha', 'low')).toBe(1000);
    expect(metrics.lookupGdpAt('p/alpha', 'max')).toBe(1000);
  });

  it('empty level records leave every lookup plain', () => {
    world({ gdpval_levels: {}, capability_levels: {} });
    expect(metrics.lookupGdpAt('p/alpha', 'low')).toBe(1838);
    expect(metrics.lookupCapabilityAt('p/alpha', 'coding', 'low')).toBe(1954);
  });

  it('a later cache without the model drops its level entries (mirror is replaced)', () => {
    world({ gdpval_levels: { 'other@low': 1 } });
    expect(metrics.lookupGdpAt('p/alpha', 'low')).toBe(1838);
  });
});

describe('lookupCapabilityAt', () => {
  it('returns the column at the effective level', () => {
    expect(metrics.lookupCapabilityAt('p/alpha', 'coding', 'low')).toBe(606);
    expect(metrics.lookupCapabilityAt('p/alpha', 'coding', 'max')).toBe(1954);
  });

  it('resolves each column independently', () => {
    // reasoning is measured at max only: the nearest measured level for low
    expect(metrics.lookupCapabilityAt('p/alpha', 'reasoning', 'low')).toBe(45);
    expect(metrics.lookupCapabilityAt('p/alpha', 'briefcase', 'low')).toBe(1268);
  });

  it('a family whose level entries lack the column keeps the plain value', () => {
    world({ capability_levels: { 'alpha@low': { briefcase: 1268 } } });
    expect(metrics.lookupCapabilityAt('p/alpha', 'coding', 'low')).toBe(1954);
  });

  it('a Non-reasoning record answers only at off', () => {
    expect(metrics.lookupCapabilityAt('p/gamma', 'briefcase', 'off')).toBe(1000);
    expect(metrics.lookupCapabilityAt('p/gamma', 'briefcase', 'high')).toBe(1400);
  });

  it('an unknown level is the plain lookup', () => {
    expect(metrics.lookupCapabilityAt('p/alpha', 'coding', null)).toBe(1954);
  });

  it('an unresolvable model is null', () => {
    expect(metrics.lookupCapabilityAt('p/zzz-unknown-model', 'coding', 'low')).toBeNull();
  });
});
