// test/relative-group-floors.test.ts
// Group floors and caps relative to the scored pool
// (docs/adr/0040-group-floors-relative-to-the-pool.md): independent gates,
// max_gdpval_pct, min_score_pct, the base over the eligible pool, the
// stand-downs, and no pct gate on the persisted list.

import { describe, it, expect, beforeEach } from 'vitest';
import { freshCapabilityFilters } from './helpers/capability-filters.ts';

const ref = (slug: string): string => `acme/${slug}`;
const SCORES: Record<string, number> = {
  top: 2000,
  high: 1900,
  mid: 1500,
  low: 1000,
  tiny: 900,
};
const REFS = Object.keys(SCORES).map(ref);

function config(extra: Record<string, unknown> = {}): any {
  return {
    model_groups: {},
    model_metrics: {},
    providers: {},
    gdpval_builtin: SCORES,
    ...extra,
  };
}

async function filter(
  group: Record<string, unknown>,
  refs: string[] = REFS,
  opts: { cfg?: Record<string, unknown>; profiles?: Record<string, any> } = {}
): Promise<string[]> {
  const { routing, cfg } = await freshCapabilityFilters(
    opts.profiles ?? {},
    { g: group },
    config(opts.cfg)
  );
  return routing.applyGroupFilters(refs, group as any, cfg).map((r) => r.replace('acme/', ''));
}

describe('independent gates', () => {
  beforeEach(() => undefined);

  it('an absolute floor does not switch the pct floor off', async () => {
    // min_gdpval 950 alone keeps top/high/mid/low; pct 70 (1400) must also bite
    expect(await filter({ method: 'best', min_gdpval: 950, min_gdpval_pct: 70 })).toEqual([
      'top',
      'high',
      'mid',
    ]);
  });

  it('the absolute floor still bites where it is the stricter one', async () => {
    expect(await filter({ method: 'best', min_gdpval: 1950, min_gdpval_pct: 10 })).toEqual(['top']);
  });
});

describe('max_gdpval_pct', () => {
  it('drops everything above the percentage of the pool best', async () => {
    // 80 % of 2000 = 1600
    expect(await filter({ method: 'best', max_gdpval_pct: 80 })).toEqual(['mid', 'low', 'tiny']);
  });

  it('combines with the pct floor into a band', async () => {
    expect(await filter({ method: 'best', min_gdpval_pct: 90, max_gdpval_pct: 96 })).toEqual([
      'high',
    ]);
  });

  it('a model without a score fails a positive pct cap (null-fails, like max_gdpval)', async () => {
    const out = await filter({ method: 'best', max_gdpval_pct: 80 }, [...REFS, ref('unknown-x')]);
    expect(out).not.toContain('unknown-x');
  });

  it('is skipped when the group sets no cap', async () => {
    expect(await filter({ method: 'best' })).toHaveLength(5);
  });
});

describe('the pct base is the eligible pool', () => {
  it('an excluded high scorer does not inflate the floor', async () => {
    // top excluded: base 1900, 77 % = 1463 keeps mid (1500); with top in the
    // base (2000) the floor would be 1540 and mid would drop
    const out = await filter({
      method: 'best',
      exclude_models: ['acme/top'],
      min_gdpval_pct: 77,
    });
    expect(out).toEqual(['high', 'mid']);
  });

  it('an excluded provider does not set the base', async () => {
    const mixed = [...REFS, 'other/giant'];
    const out = await filter(
      { method: 'best', exclude_providers: ['other'], min_gdpval_pct: 70 },
      mixed,
      { cfg: { gdpval_builtin: { ...SCORES, giant: 9000 } } }
    );
    expect(out).toEqual(['top', 'high', 'mid']);
  });

  it('a model above the absolute cap does not set the base', async () => {
    // cap 1950 removes top; base 1900, 77 % = 1463 keeps mid (base 2000 would not)
    expect(await filter({ method: 'best', max_gdpval: 1950, min_gdpval_pct: 77 })).toEqual([
      'high',
      'mid',
    ]);
  });

  it('a model the cost gate drops does not set the base', async () => {
    const cost = (c: number): { cost_per_m: number } => ({ cost_per_m: c });
    const out = await filter({ method: 'best', max_cost: 1, min_gdpval_pct: 77 }, REFS, {
      cfg: {
        providers: { acme: { billing: 'pay_per_token' } },
        model_metrics: {
          'acme/top': cost(50),
          'acme/high': cost(0.5),
          'acme/mid': cost(0.5),
          'acme/low': cost(0.5),
          'acme/tiny': cost(0.5),
        },
      },
    });
    // top fails max_cost; base 1900, 77 % = 1463 keeps mid
    expect(out).toEqual(['high', 'mid']);
  });
});

describe('stand-downs', () => {
  it('a pool of fewer than 3 scored refs skips the pct gates', async () => {
    const two = [ref('top'), ref('tiny')];
    expect(await filter({ method: 'best', min_gdpval_pct: 95 }, two)).toEqual(['top', 'tiny']);
    expect(await filter({ method: 'best', max_gdpval_pct: 10 }, two)).toEqual(['top', 'tiny']);
  });

  it('a pool of exactly 3 scored refs applies them', async () => {
    const three = [ref('top'), ref('mid'), ref('tiny')];
    expect(await filter({ method: 'best', min_gdpval_pct: 70 }, three)).toEqual(['top', 'mid']);
  });

  it('refs without a score do not count toward the pool size', async () => {
    const out = await filter({ method: 'best', min_gdpval_pct: 95 }, [
      ref('top'),
      ref('tiny'),
      ref('nada-1'),
      ref('nada-2'),
    ]);
    // two scored refs: the gate stands down; the unscored ones fail the
    // ABSOLUTE rule only when an absolute gate is set, so all four stay
    expect(out).toEqual(['top', 'tiny', 'nada-1', 'nada-2']);
  });

  it('a non-positive best value skips the pct gates', async () => {
    const neg = ['n1', 'n2', 'n3'].map(ref);
    const out = await filter({ method: 'best', min_gdpval_pct: 50 }, neg, {
      cfg: { gdpval_builtin: { n1: -100, n2: -200, n3: -300 } },
    });
    expect(out).toEqual(['n1', 'n2', 'n3']);
  });

  it('the absolute gates still apply while the pct gates stand down', async () => {
    const two = [ref('top'), ref('tiny')];
    expect(await filter({ method: 'best', min_gdpval: 1000, min_gdpval_pct: 95 }, two)).toEqual([
      'top',
    ]);
  });
});

describe('min_score_pct (the score_by column)', () => {
  const profiles = {
    top: { reasoning: 60 },
    high: { reasoning: 55 },
    mid: { reasoning: 40 },
    low: { reasoning: 20 },
    tiny: { reasoning: 10 },
  };
  const grp = { method: 'best', score_by: 'reasoning' };

  it('keeps models at or above the percentage of the best column value', async () => {
    // 60 % of 60 = 36
    expect(await filter({ ...grp, min_score_pct: 60 }, REFS, { profiles })).toEqual([
      'top',
      'high',
      'mid',
    ]);
  });

  it('combines with the absolute min_score (both apply)', async () => {
    expect(await filter({ ...grp, min_score_pct: 60, min_score: 50 }, REFS, { profiles })).toEqual([
      'top',
      'high',
    ]);
  });

  it('has no effect on a group that ranks by gdpval (no column to read)', async () => {
    expect(await filter({ method: 'best', min_score_pct: 90 }, REFS, { profiles })).toHaveLength(5);
  });

  it('the base only counts eligible refs (an excluded best does not inflate it)', async () => {
    const out = await filter({ ...grp, min_score_pct: 80, exclude_models: ['acme/top'] }, REFS, {
      profiles,
    });
    // base 55 → 44: only high
    expect(out).toEqual(['high']);
  });

  it('stands down below 3 scored refs', async () => {
    const out = await filter({ ...grp, min_score_pct: 99 }, [ref('top'), ref('tiny')], {
      profiles,
    });
    expect(out).toEqual(['top', 'tiny']);
  });
});

describe('the persist path applies no pct gate (ADR-0040 Decision 5)', () => {
  it('applyGroupFilters with the pct gates switched off keeps the pct-failing models', async () => {
    const group = { method: 'best', min_gdpval_pct: 90, max_gdpval_pct: 95 };
    const { routing, cfg } = await freshCapabilityFilters({}, { g: group }, config());
    const live = routing.applyGroupFilters(REFS, group as any, cfg);
    expect(live).toEqual(['acme/high']);
    const persisted = routing.applyGroupFilters(
      REFS,
      group as any,
      cfg,
      false,
      undefined,
      undefined,
      undefined,
      { pctGates: false }
    );
    expect(persisted).toEqual(REFS);
  });

  it('filterModelsForGroup (the snapshot) keeps a model a pct floor would drop live', async () => {
    const group = { method: 'best', min_gdpval_pct: 90 };
    const { dyn, cfg } = await freshCapabilityFilters({}, { g: group }, config());
    const models = REFS.map((r) => ({
      ref: r,
      gdpval: SCORES[r.replace('acme/', '')],
      cost: 1,
      price: null,
      isFreeModel: false,
    }));
    const kept = dyn.filterModelsForGroup(models as any, group as any, cfg).map((m) => m.ref);
    expect(kept).toEqual(REFS);
  });
});

describe('detectGroup and the fallback ordering read a pct floor as the floor it resolves to', () => {
  const cache = {
    available_models: Object.keys(SCORES).map((id) => ({ provider: 'acme', id })),
  } as any;

  async function routerFor(groups: Record<string, any>) {
    const { routing, cfg } = await freshCapabilityFilters({}, groups, config());
    return new routing.Router(cfg, cache, new Map());
  }

  it('a model below the resolved pct floor is not labelled with the group', async () => {
    // top (best) 2000, 90 % = 1800: high (1900) is in, mid (1500) is out
    const router = await routerFor({
      elite: { method: 'best', min_gdpval_pct: 90, fallback_groups: [] },
      base: { method: 'tiered', min_gdpval: 300, fallback_groups: [] },
    });
    expect(router.detectGroup('acme/high')).toBe('elite');
    expect(router.detectGroup('acme/mid')).toBe('base');
  });

  it('a pct-floored group is tried before a lower absolute floor', async () => {
    // elite resolves to 1800, middle floors at 1000: high must label elite
    const router = await routerFor({
      middle: { method: 'tiered', min_gdpval: 1000, fallback_groups: [] },
      elite: { method: 'best', min_gdpval_pct: 90, fallback_groups: [] },
    });
    expect(router.detectGroup('acme/top')).toBe('elite');
    expect(router.detectGroup('acme/mid')).toBe('middle');
  });

  it('the no-requirement fallback does not hand out a group that has a pct floor', async () => {
    const router = await routerFor({
      planning: { method: 'best', min_gdpval_pct: 90, fallback_groups: [] },
    });
    // unscored: no tier matches by GDPval; planning requires a floor, so it
    // is not the "lowest tier without a requirement"
    expect(router.detectGroup('acme/unscored-model')).toBeNull();
  });
});

describe('review round: one base on every path, stand-down in the fallback tier, fallback order', () => {
  it('detectGroup: a pct-floored group on a stood-down pool counts as having no floor', async () => {
    const small = {
      available_models: [
        { provider: 'acme', id: 'top' },
        { provider: 'acme', id: 'tiny' },
      ],
    } as any;
    const { routing, cfg } = await freshCapabilityFilters(
      {},
      { planning: { method: 'best', min_gdpval_pct: 90, fallback_groups: [] } },
      config()
    );
    const router = new routing.Router(cfg, small, new Map());
    // two scored models: the gate stands down, so the group has no
    // requirement and is the lowest tier without one
    expect(router.detectGroup('acme/unscored-model')).toBe('planning');
  });

  it('computeFallbackGroups orders a pct-only group by the floor it resolves to', async () => {
    const { dyn } = await freshCapabilityFilters({}, {}, config());
    const groups: Record<string, any> = {
      low: { method: 'best', min_gdpval: 800 },
      pct: { method: 'best', min_gdpval_pct: 90 },
      high: { method: 'best', min_gdpval: 1600 },
    };
    dyn.computeFallbackGroups(groups, (g: any) => (g.min_gdpval_pct ? 1200 : undefined));
    // pct resolves to 1200: above low, below high. Unresolved it would count as
    // "no constraint" (750) and sort below low.
    expect(groups.low.fallback_groups).toEqual(['pct', 'high']);
    expect(groups.high.fallback_groups).toEqual(['pct', 'low']);
  });

  it('computeFallbackGroups keeps the old order without a resolver', async () => {
    const { dyn } = await freshCapabilityFilters({}, {}, config());
    const groups: Record<string, any> = {
      low: { method: 'best', min_gdpval: 800 },
      pct: { method: 'best', min_gdpval_pct: 90 },
    };
    dyn.computeFallbackGroups(groups);
    expect(groups.low.fallback_groups).toEqual(['pct']);
  });

  it('resolvedMinGdpval is the stricter of the absolute floor and the pct value', async () => {
    const { routing } = await freshCapabilityFilters({}, {}, config());
    const L = { gdp: (r: string) => SCORES[r.replace('acme/', '')] ?? null } as any;
    expect(routing.resolvedMinGdpval({ method: 'best', min_gdpval_pct: 90 }, REFS, L)).toBe(1800);
    expect(
      routing.resolvedMinGdpval({ method: 'best', min_gdpval: 1900, min_gdpval_pct: 90 }, REFS, L)
    ).toBe(1900);
    expect(
      routing.resolvedMinGdpval(
        { method: 'best', min_gdpval: 100, min_gdpval_pct: 90 },
        REFS.slice(0, 2),
        L
      )
    ).toBe(100);
  });

  it('the base is the same with a models list as without it, live and display (I-3)', async () => {
    // persisted list B,C,D: it lost A (2000, reasoning 20) to min_score 35.
    // The base must still count A: 90 % of 2000 = 1800, nothing passes. Over
    // the list alone the base would be 1500 and B and C would pass.
    const scores: Record<string, number> = { a: 2000, b: 1500, c: 1400, d: 1300 };
    const profiles = {
      a: { reasoning: 20 },
      b: { reasoning: 60 },
      c: { reasoning: 50 },
      d: { reasoning: 40 },
    };
    const g = {
      method: 'best',
      score_by: 'reasoning',
      min_score: 35,
      min_gdpval_pct: 90,
      models: ['acme/b', 'acme/c', 'acme/d'],
      fallback_groups: [],
    };
    const { routing, cfg } = await freshCapabilityFilters(
      profiles,
      { g },
      config({ gdpval_builtin: scores })
    );
    const cache = {
      available_models: Object.keys(scores).map((id) => ({ provider: 'acme', id })),
      capability_profiles: profiles,
    } as any;
    const router = new routing.Router(cfg, cache, new Map());
    const live = router.resolve('g');
    expect(live?.candidates ?? []).toEqual([]);
    expect(router.getTopModels('g', 5).models).toEqual([]);
  });
});
