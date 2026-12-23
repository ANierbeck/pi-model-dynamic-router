// test/resolve-fallback-visibility.test.ts
// Red-first regression test for
// docs/plans/2026-12-22-resolve-fallback-not-visible.md: resolve_model_group
// labeled fallback-group (cascade) candidates with the REQUESTED group name.
// GroupResolution now carries the serving group (group) and the requested
// group (requestedGroup); the tool names both when they differ and keeps the
// old text byte-identical when they are equal. The fixture drives a REAL
// Router resolution through createTools and the registered tool — the
// metadata comes from the Router, not from a stub.
import { describe, it, expect, vi } from 'vitest';

import { Router } from '../src/routing.js';
import * as metricsModule from '../src/metrics.js';
import { createTools } from '../src/tools.ts';
import { createPinHandoff } from '../src/virtual-selection.ts';
import type { Config, Cache } from '../src/types.js';

const testConfig: Config = {
  model_groups: {
    // Requested group: explicit models list that intersects the discovered
    // refs to EMPTY, so resolve() cascades through fallback_groups.
    planning: {
      method: 'best',
      models: ['provx/never-discovered'],
      fallback_groups: ['code_complex'],
    },
    // One healthy discovered candidate (provx/aaa from available_models).
    code_complex: { method: 'best' },
  },
  model_metrics: {
    'provx/aaa': { gdpval: 300, throughput_tps: 10, avg_latency_ms: 100, cost_per_m: 2 },
  },
  providers: {},
} as any;

const cache: Cache = {
  available_models: [{ id: 'aaa', provider: 'provx', cost_per_m: 2 }],
} as any;

metricsModule.setConfig(testConfig);
metricsModule.setCache(cache);
metricsModule.setModelRegistry({ find: () => undefined } as any);

function setup() {
  const router = new Router(testConfig, cache, new Map());
  const registerTool = vi.fn();
  createTools({
    cfg: testConfig,
    cfgPath: '/dev/null',
    fmtModel: (ref: string) => ref,
    getM: () => ({ gdpval: 300, throughput_tps: 10 }) as any,
    load: () => {},
    pins: createPinHandoff(),
    pi: { registerTool } as any,
    // The REAL Router resolution path (what index.ts wires in).
    resolve: (name: string) => router.resolve(name),
  });
  const tool = registerTool.mock.calls.find((c) => c[0]?.name === 'resolve_model_group')![0];
  const call = (group: string) => tool.execute('t', { group }, undefined, undefined, {});
  return { router, call };
}

describe('resolve_model_group fallback visibility', () => {
  it('names both groups when the requested group cascades to a fallback', async () => {
    const { call } = setup();
    const result = await call('planning');
    expect(result.content[0].text).toContain(
      '"planning" (best) — served by "code_complex" (best) → provx/aaa'
    );
    expect(result.details).toEqual({
      group: 'code_complex',
      requestedGroup: 'planning',
      selected: 'provx/aaa',
      provider: 'provx',
      modelId: 'aaa',
      candidates: ['provx/aaa'],
    });
  });

  it('keeps the old text byte-identical when serving group equals requested group', async () => {
    const { call } = setup();
    const result = await call('code_complex');
    expect(result.content[0].text).toBe('"code_complex" (best) → provx/aaa\n\nprovx/aaa');
    expect(result.details).toEqual({
      group: 'code_complex',
      requestedGroup: 'code_complex',
      selected: 'provx/aaa',
      provider: 'provx',
      modelId: 'aaa',
      candidates: ['provx/aaa'],
    });
  });
});

describe('Router.resolve group/requestedGroup metadata', () => {
  it('stamps the serving group and preserves it across the cascade', () => {
    const { router } = setup();
    const res = router.resolve('planning');
    expect(res).not.toBeNull();
    expect(res!.selected).toBe('provx/aaa');
    expect(res!.group).toBe('code_complex');
    expect(res!.requestedGroup).toBe('planning');
  });

  it('stamps group = requestedGroup on a healthy primary', () => {
    const { router } = setup();
    const res = router.resolve('code_complex');
    expect(res).not.toBeNull();
    expect(res!.group).toBe('code_complex');
    expect(res!.requestedGroup).toBe('code_complex');
  });
});
