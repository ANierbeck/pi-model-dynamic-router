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
//   non-number turn start — getTurnDriverRef / getCurModel ignore a non-number
//                          turn start, like noteTurnStart does (ids 1232, 1234,
//                          1249, 1251; same input as the N12 pin for id 388)
//   context window type  — lookupContextWindow ignores a non-number registry
//                          context window (id 239)
//
// Not pinned, equivalent (documented in the triage ledger): the optional call
// in the free-model auth gate (664) is guarded by `canAnswerAuth`.

import { describe, expect, it, vi } from 'vitest';
import * as m from '../src/metrics.ts';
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

describe('a non-number turn start is ignored (1232, 1249)', () => {
  it('getTurnDriverRef and getCurModel return the pinned ref for a string turn start', () => {
    vi.useFakeTimers({ now: 5000 });
    try {
      const r = mkRouter();
      r.setCurModel('prov/a'); // pinned at t=5000
      // A string is not a turn boundary: '9000' > 0 and 5000 < '9000' would
      // otherwise read the pin as stale.
      expect(r.getTurnDriverRef('9000' as unknown as number)).toBe('prov/a');
      expect(r.getCurModel('9000' as unknown as number)).toBe('prov/a');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('lookupContextWindow with a non-number registry window (239)', () => {
  it('falls through to the scan cache instead of returning the string', () => {
    m.setCache({ available_models: [] } as never);
    m.setModelRegistry({ find: () => ({ contextWindow: '200000' }) } as never);
    try {
      expect(m.lookupContextWindow('prov/model')).toBeNull();
    } finally {
      m.setModelRegistry(null);
    }
  });
});
