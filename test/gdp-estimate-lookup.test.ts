// test/gdp-estimate-lookup.test.ts
// A model AA has not benchmarked on GDPval-AA gets an ESTIMATE from its
// Briefcase column: lookupGdp answers with it, lookupGdpMeasured never does,
// isGdpEstimated says which one the value is, and a measured score always wins
// (docs/plans/2026-12-21-score-sources-for-new-models.md, decision 2 option B).

import { describe, it, expect } from 'vitest';
import { freshCapabilityFilters } from './helpers/capability-filters.ts';

const N = 30;
/** 30 slugs on gdpval = 200 + 0.9 x briefcase. */
function measured(): { builtin: Record<string, number>; profiles: Record<string, any> } {
  const builtin: Record<string, number> = {};
  const profiles: Record<string, any> = {};
  for (let i = 0; i < N; i++) {
    const b = 800 + i * 40;
    builtin[`m${i}`] = 200 + 0.9 * b;
    profiles[`m${i}`] = { briefcase: b };
  }
  return { builtin, profiles };
}

async function world(
  extraProfiles: Record<string, any> = {},
  opts: { builtin?: Record<string, number>; levels?: Record<string, any>; cfg?: any } = {}
) {
  const m = measured();
  const profiles = { ...m.profiles, ...extraProfiles };
  const fx = await freshCapabilityFilters(
    profiles,
    { g: { method: 'best', min_gdpval: 1100, fallback_groups: [] } },
    { gdpval_builtin: { ...m.builtin, ...(opts.builtin ?? {}) }, ...(opts.cfg ?? {}) }
  );
  if (opts.levels) {
    fx.metrics.setCache({
      available_models: [],
      capability_profiles: profiles,
      capability_levels: opts.levels,
    } as any);
  }
  return fx;
}

describe('lookupGdp with the Briefcase estimate', () => {
  it('estimates a model that has a Briefcase value and no GDPval', async () => {
    const { metrics } = await world({ newbie: { briefcase: 1500 } });
    // line: 200 + 0.9 x 1500 = 1550
    expect(metrics.lookupGdp('acme/newbie')).toBeCloseTo(1550, 3);
    expect(metrics.isGdpEstimated('acme/newbie')).toBe(true);
    expect(metrics.lookupGdpMeasured('acme/newbie')).toBeNull();
  });

  it('a measured score always wins and is not flagged', async () => {
    const { metrics } = await world({ m3: { briefcase: 1500 } });
    expect(metrics.lookupGdp('acme/m3')).toBeCloseTo(200 + 0.9 * 920, 3);
    expect(metrics.isGdpEstimated('acme/m3')).toBe(false);
    expect(metrics.lookupGdpMeasured('acme/m3')).toBeCloseTo(200 + 0.9 * 920, 3);
  });

  it('a manual gdpval_builtin override is a measured value', async () => {
    const { metrics } = await world({ newbie: { briefcase: 1500 } }, { builtin: { newbie: 1234 } });
    expect(metrics.lookupGdp('acme/newbie')).toBe(1234);
    expect(metrics.isGdpEstimated('acme/newbie')).toBe(false);
  });

  it('stays null without a Briefcase value', async () => {
    const { metrics } = await world({ coder: { coding: 1500 }, ghost: {} });
    expect(metrics.lookupGdp('acme/coder')).toBeNull();
    expect(metrics.lookupGdp('acme/ghost')).toBeNull();
    expect(metrics.lookupGdp('acme/unknown')).toBeNull();
    expect(metrics.isGdpEstimated('acme/unknown')).toBe(false);
  });

  it('stands down when the fit is not trusted (too few pairs)', async () => {
    const fx = await freshCapabilityFilters(
      { a: { briefcase: 1000 }, b: { briefcase: 1100 }, newbie: { briefcase: 1500 } },
      {},
      { gdpval_builtin: { a: 1100, b: 1200 } }
    );
    expect(fx.metrics.lookupGdp('acme/newbie')).toBeNull();
    expect(fx.metrics.gdpEstimatorInfo()).toBeNull();
  });

  it('follows the stores: a new cache refits the line', async () => {
    const { metrics } = await world({ newbie: { briefcase: 1500 } });
    const before = metrics.lookupGdp('acme/newbie')!;
    const shifted: Record<string, any> = {};
    for (let i = 0; i < N; i++) shifted[`m${i}`] = { briefcase: 800 + i * 40 - 100 };
    shifted.newbie = { briefcase: 1500 };
    metrics.setCache({ available_models: [], capability_profiles: shifted } as any);
    // every briefcase is 100 lower, so the same gdpval now sits 90 higher on the line
    expect(metrics.lookupGdp('acme/newbie')!).toBeCloseTo(before + 90, 3);
  });

  it('reports what the fit rests on', async () => {
    const { metrics } = await world({ newbie: { briefcase: 1500 } });
    const info = metrics.gdpEstimatorInfo()!;
    expect(info.pairs).toBe(N);
    expect(info.slope).toBeCloseTo(0.9, 6);
    expect(info.rho).toBeCloseTo(1, 6);
  });
});

describe('lookupGdpAt with the Briefcase estimate', () => {
  it('estimates from the Briefcase value of the same effort level', async () => {
    const { metrics } = await world(
      { newbie: { briefcase: 1500 } },
      { levels: { 'newbie@low': { briefcase: 1100 }, 'newbie@high': { briefcase: 1500 } } }
    );
    expect(metrics.lookupGdpAt('acme/newbie', 'low')).toBeCloseTo(200 + 0.9 * 1100, 3);
    expect(metrics.lookupGdpAt('acme/newbie', 'high')).toBeCloseTo(1550, 3);
    expect(metrics.lookupGdpAt('acme/newbie', null)).toBeCloseTo(1550, 3);
  });
});

describe('the estimate takes part in the group filters', () => {
  it('admits an estimated model at a floor and flags nothing as measured', async () => {
    const { routing, cfg } = await world({ newbie: { briefcase: 1500 }, weak: { briefcase: 700 } });
    const kept = routing.applyGroupFilters(
      ['acme/newbie', 'acme/weak', 'acme/m29'],
      cfg.model_groups.g,
      cfg
    );
    // newbie 1550 passes min_gdpval 1100; weak 830 does not; m29 is measured
    expect(kept).toEqual(['acme/newbie', 'acme/m29']);
  });
});

describe('/router status shows the estimate', () => {
  it('names the fit and the number of estimated models, and is silent without a fit', async () => {
    const { registerRouterCommand, runRouterCommand } = await import('./helpers/router-command.ts');
    const rtOver = {
      router: { allDiscoveredRefs: () => [], setSessionCtx: () => undefined },
      cache: {},
      rateLimitManager: { getLimits: () => new Map() },
      isLimited: () => false,
      limitSecs: () => 0,
      getUsage: () => undefined,
      getTopModels: () => [],
      getM: () => undefined,
      costMux: () => 1,
      pins: new Map(),
      served: new Map(),
    };
    const statusOf = async (): Promise<string> =>
      (await runRouterCommand(registerRouterCommand(rtOver as any), '')).join('\n');
    // the handler reads the metrics module the harness imports, so seed THAT one
    const metrics = await import('../src/metrics.ts');
    metrics.setConfig({ model_groups: {}, gdpval_builtin: {} } as any);
    metrics.setCache({ available_models: [], capability_profiles: {} } as any);
    expect(await statusOf()).not.toContain('GDPval estimate');
    const m = measured();
    metrics.setConfig({ model_groups: {}, gdpval_builtin: m.builtin } as any);
    metrics.setCache({
      available_models: [],
      capability_profiles: { ...m.profiles, newbie: { briefcase: 1500 } },
    } as any);
    expect(await statusOf()).toContain(
      `GDPval estimate: Briefcase line over ${N} rated models (rank correlation 1.00)`
    );
  });
});
