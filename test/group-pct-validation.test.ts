// The pool-relative floors and caps (ADR-0040) are percentages. A value that is
// not a number in (0, 100] would turn the threshold into NaN or nonsense and
// empty the group, so the loader drops it and says so; 0 stays "off".

import { describe, it, expect, vi } from 'vitest';

vi.mock('../src/logger.ts', async (orig) => {
  const actual = await orig<typeof import('../src/logger.ts')>();
  return { ...actual, warnLog: vi.fn() };
});
import { useConfigLayers } from './helpers/config-layer.ts';

const { loadWithProjectLayer, loadWithGlobalLayer, warnings } = useConfigLayers('pct-validation');

describe('pct keys of a group override', () => {
  it.each(['min_gdpval_pct', 'max_gdpval_pct', 'min_score_pct'])(
    'drops an unusable %s and warns once',
    (key) => {
      for (const bad of ['70%', 120, -5]) {
        const { config } = loadWithProjectLayer({ model_groups: { standard: { [key]: bad } } });
        expect((config.model_groups.standard as any)[key]).toBeUndefined();
        const w = warnings().filter((m) => m.includes(key));
        expect(w).toHaveLength(1);
        expect(w[0]).toContain('standard');
        vi.clearAllMocks();
      }
    }
  );

  it('reads a quoted number as that number, as 2.0.2 did', () => {
    const { config } = loadWithProjectLayer({
      model_groups: { standard: { min_gdpval_pct: '75' } },
    });
    expect(config.model_groups.standard.min_gdpval_pct).toBe(75);
  });

  it('keeps the lower layer value when a higher layer is unusable', () => {
    loadWithGlobalLayer({ model_groups: { standard: { min_gdpval_pct: 70 } } });
    const { config } = loadWithProjectLayer({
      model_groups: { standard: { min_gdpval_pct: 'high' } },
    });
    expect(config.model_groups.standard.min_gdpval_pct).toBe(70);
  });

  it('keeps usable values and the 0 that switches a gate off', () => {
    const { config } = loadWithProjectLayer({
      model_groups: { standard: { min_gdpval_pct: 100, max_gdpval_pct: 0, min_score_pct: 0.5 } },
    });
    expect(config.model_groups.standard).toMatchObject({
      min_gdpval_pct: 100,
      max_gdpval_pct: 0,
      min_score_pct: 0.5,
    });
    expect(warnings().filter((m) => m.includes('_pct'))).toHaveLength(0);
  });
});
