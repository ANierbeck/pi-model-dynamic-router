// test/routing-recheck-pins.test.ts — pins for the routing.ts survivors of the
// 2026-12-12 full-suite recheck (docs/mutation-triage.md, "Recheck of the 88
// carry-over rows"). Each pin is named by the mutant id it kills.
//
//   pct gate, empty pool — an unscored ref fails a min_gdpval_pct gate when the
//                          pool maximum is 0 (threshold 0; id 1047)
//   current-turn ref     — getCurModel(turnStart) returns the ref set during the
//                          current turn; `&&` → `||` on the turn check is caught
//                          (id 1250)
//
// Not pinned, equivalent (documented in the triage ledger): the `typeof
// turnStartMs === 'number'` clauses (ids 1232, 1249) and the `turnStartMs > 0`
// clauses (ids 1234, 1251) are redundant under `turnStartMs: number | undefined`
// with timestamps >= 0, and the optional call in the free-model auth gate (664)
// is guarded by `canAnswerAuth`.

import { describe, expect, it, vi } from 'vitest';
import { applyGroupFilters, Router, type GroupFilterLookups } from '../src/routing.ts';
import type { Config, Group } from '../src/types.ts';

const CFG = { model_groups: {}, model_metrics: {}, providers: {} } as unknown as Config;

const gdpOnly = (gdp: Record<string, number>): GroupFilterLookups => ({
  gdp: (ref) => gdp[ref] ?? null,
  cost: () => 'unknown',
  price: () => null,
  contextWindow: () => null,
  isFree: () => false,
});

const mkRouter = (): Router => new Router(CFG, {} as never, new Map() as never);

describe('min_gdpval_pct on a pool whose maximum is 0 (1047)', () => {
  it('drops an unscored ref: the threshold is 0 and a missing score is not 0', () => {
    const kept = applyGroupFilters(
      ['cheap/zero', 'cheap/unscored'],
      { method: 'best', min_gdpval_pct: 50 } as Group,
      CFG,
      false,
      undefined,
      gdpOnly({ 'cheap/zero': 0 })
    );
    expect(kept).toEqual(['cheap/zero']);
  });
});

describe('getCurModel against the current turn (1250)', () => {
  it('returns a ref set during the current turn, and nothing for a ref from an earlier turn', () => {
    vi.useFakeTimers({ now: 5000 });
    try {
      const r = mkRouter();
      r.setCurModel('prov/a'); // set at t=5000
      expect(r.getCurModel(4000)).toBe('prov/a'); // turn started at 4000: ref is current
      expect(r.getCurModel(6000)).toBe(''); // turn started at 6000: ref is stale
    } finally {
      vi.useRealTimers();
    }
  });
});
