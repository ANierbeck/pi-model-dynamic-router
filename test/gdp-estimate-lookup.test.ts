// test/gdp-estimate-lookup.test.ts
// A model AA has not benchmarked on GDPval-AA gets an ESTIMATE from its
// Briefcase column: lookupGdp answers with it, lookupGdpMeasured never does,
// isGdpEstimated says which one the value is, and a measured score always wins
// (docs/plans/2026-12-21-score-sources-for-new-models.md, decision 2 option B).

import { describe, it, expect } from 'vitest';
import { freshCapabilityFilters } from './helpers/capability-filters.ts';

const N = 30;
/** 30 slugs on gdpval = 200 + 0.9 x briefcase. */
function measured(n: number = N): {
  builtin: Record<string, number>;
  profiles: Record<string, any>;
} {
  const builtin: Record<string, number> = {};
  const profiles: Record<string, any> = {};
  for (let i = 0; i < n; i++) {
    const b = 800 + i * 40;
    builtin[`m${i}`] = 200 + 0.9 * b;
    profiles[`m${i}`] = { briefcase: b };
  }
  return { builtin, profiles };
}

async function world(
  extraProfiles: Record<string, any> = {},
  opts: {
    builtin?: Record<string, number>;
    levels?: Record<string, any>;
    cfg?: any;
    pairs?: number;
  } = {}
) {
  const m = measured(opts.pairs);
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

  it("a guessed LLM match does not displace the model's own profile", async () => {
    const { metrics } = await world({ 'newbie-5-4': { briefcase: 1500 } });
    metrics.setLlmMatches({ 'acme/newbie-5.4': 'm3' });

    expect(metrics.isGdpEstimated('acme/newbie-5.4')).toBe(true);
    expect(metrics.lookupGdp('acme/newbie-5.4')).toBeCloseTo(1550, 3);
  });

  it('keeps the guessed match when the own profile cannot be estimated', async () => {
    const { metrics } = await world({ 'newbie-5-4': { reasoning: 40 } });
    metrics.setLlmMatches({ 'acme/newbie-5.4': 'm3' });

    expect(metrics.lookupGdp('acme/newbie-5.4')).toBeCloseTo(200 + 0.9 * 920, 3);
  });

  it('keeps the guessed match when too few pairs back an estimate', async () => {
    const { metrics } = await world({ 'newbie-5-4': { briefcase: 1500 } }, { pairs: 10 });
    metrics.setLlmMatches({ 'acme/newbie-5.4': 'm3' });

    expect(metrics.lookupGdp('acme/newbie-5.4')).toBeCloseTo(200 + 0.9 * 920, 3);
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

describe('review round: edges of the estimate', () => {
  it('a configured model_metrics gdpval beats the estimate, the estimate beats the 50 placeholder', async () => {
    const { metrics } = await world(
      { newbie: { briefcase: 1500 }, pinned: { briefcase: 1500 } },
      { cfg: { model_metrics: { 'acme/pinned': { gdpval: 777 } } } }
    );
    metrics.setModelRegistry({ find: () => undefined } as any);
    expect(metrics.getM('acme/pinned').gdpval).toBe(777);
    expect(metrics.getM('acme/newbie').gdpval).toBeCloseTo(1550, 3);
    expect(metrics.getM('acme/unrated').gdpval).toBe(50);
  });

  it('an Ollama heuristic (cache.gdpval_estimated) is flagged estimated, not measured', async () => {
    const { metrics } = await world();
    metrics.setCache({
      available_models: [],
      gdpval_scores: { 'gemma-3': 640 },
      gdpval_estimated: ['gemma-3'],
    } as any);
    expect(metrics.lookupGdp('ollama/gemma-3')).toBe(640);
    expect(metrics.isGdpEstimated('ollama/gemma-3')).toBe(true);
    expect(metrics.isGdpEstimated('acme/m3')).toBe(false);
  });

  it('the fit leaves out the Ollama heuristics and refits when only that list changes', async () => {
    const { metrics } = await world();
    const before = metrics.gdpEstimatorInfo()!.pairs;
    // 30 brand-new heuristic pairs that would swell the fit if they counted
    const gdp: Record<string, number> = {};
    const prof: Record<string, any> = {};
    for (let i = 0; i < 30; i++) {
      gdp[`h${i}`] = 100 + i;
      prof[`h${i}`] = { briefcase: 2000 - i };
    }
    metrics.setCache({
      available_models: [],
      gdpval_scores: gdp,
      capability_profiles: { ...measured().profiles, ...prof },
      gdpval_estimated: Object.keys(gdp),
    } as any);
    expect(metrics.gdpEstimatorInfo()!.pairs).toBe(before);
    // the list changes alone: the same slugs now count as measured
    metrics.setCache({ available_models: [], gdpval_estimated: [] } as any);
    expect(metrics.gdpEstimatorInfo()).toBeNull(); // 60 pairs, but the junk pairs destroy the correlation
  });

  it('a slug named like a prototype member is not a score', async () => {
    const { metrics } = await world({ constructor: { briefcase: 1400 } });
    expect(typeof metrics.lookupGdp('acme/constructor')).not.toBe('function');
  });

  it('a model only on the models page resolves, a variant of it does not (variant veto)', async () => {
    const { metrics } = await world({ 'zeta-5': { briefcase: 1500 } });
    expect(metrics.resolveSlug('acme/zeta-5')).toBe('zeta-5'); // positive control
    expect(metrics.resolveSlug('acme/zeta-5-mini')).toBeUndefined();
    expect(metrics.lookupGdp('acme/zeta-5-mini')).toBeNull();
  });
});

describe('resolveSlug: capability-only exact match beats fuzzy score-key match', () => {
  it('an exact capability-profile key wins over a fuzzy measured score key', async () => {
    const { metrics } = await world(
      { 'glm-5-4': { briefcase: 1652.44 } },
      { builtin: { 'glm-5-3': 1664.68 } }
    );
    // openrouter/z-ai/glm-5.4 normalizes to glm54. The score key glm-5-3
    // (glm53) only fuzzy-matches (same letters, same major version), while
    // the capability-only key glm-5-4 is an exact normalized + raw-tuple hit.
    // The exact capability hit must win over the fuzzy score-key match.
    expect(metrics.resolveSlug('openrouter/z-ai/glm-5.4')).toBe('glm-5-4');
    expect(metrics.lookupGdpMeasured('openrouter/z-ai/glm-5.4')).toBeNull();
    expect(metrics.isGdpEstimated('openrouter/z-ai/glm-5.4')).toBe(true);
    expect(metrics.lookupGdp('openrouter/z-ai/glm-5.4')).toBeCloseTo(200 + 0.9 * 1652.44, 3);
  });

  it('a version-less ref still resolves to the measured score key', async () => {
    const { metrics } = await world(
      { 'glm-5-4': { briefcase: 1652.44 } },
      { builtin: { 'glm-5-3': 1664.68 } }
    );
    // glm-5 has no exact normalized match against either glm-5-3 (glm53)
    // or glm-5-4 (glm54), so the fuzzy score-key path decides as before.
    expect(metrics.resolveSlug('openrouter/z-ai/glm-5')).toBe('glm-5-3');
  });

  it('an exact measured builtin stays measured, not estimated', async () => {
    const { metrics } = await world(
      { 'glm-5-4': { briefcase: 1652.44 } },
      { builtin: { 'glm-5-3': 1664.68, 'glm-5-4': 1700 } }
    );
    // glm-5-4 is now a score key too — the exact score-key match (stage 2a)
    // fires first and measured data is never displaced by an estimate.
    expect(metrics.resolveSlug('openrouter/z-ai/glm-5.4')).toBe('glm-5-4');
    expect(metrics.lookupGdpMeasured('openrouter/z-ai/glm-5.4')).toBe(1700);
    expect(metrics.isGdpEstimated('openrouter/z-ai/glm-5.4')).toBe(false);
  });

  it('an exclusion-vetoed ref never resolves through a capability-only key', async () => {
    const { metrics } = await world({ 'ocr-5-4': { briefcase: 1500 } });
    expect(metrics.resolveSlug('acme/ocr-5-4')).toBeNull();
    expect(metrics.lookupGdp('acme/ocr-5-4')).toBeNull();
  });

  it('a bare-major ref is not captured by an exact capability-only key', async () => {
    const { metrics } = await world(
      { 'glm-5': { briefcase: 1500 }, 'glm-5-3': { briefcase: 1600 } },
      { builtin: { 'glm-5-3': 1664.68 } }
    );
    expect(metrics.resolveSlug('openrouter/z-ai/glm-5')).toBe('glm-5-3');
  });
});
