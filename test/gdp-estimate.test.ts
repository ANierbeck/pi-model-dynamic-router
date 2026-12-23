// test/gdp-estimate.test.ts
// The GDPval estimate from the Briefcase column: a robust (Theil-Sen) line over
// the slugs that carry both values, trusted only on enough pairs and a strong
// rank correlation. Measured on 2026-12-22: 77 pairs, Spearman 0.970, leave-one-out
// median error 54 Elo (docs/research/2026-12-22-briefcase-gdpval-fit.md).

import { describe, it, expect } from 'vitest';
import {
  fitGdpEstimator,
  estimateGdp,
  formatEstimatorLine,
  MIN_ESTIMATE_PAIRS,
  MIN_ESTIMATE_RHO,
} from '../src/gdp-estimate.ts';

/** n slugs on the line gdpval = 200 + 0.9 x briefcase, plus optional noise. */
function world(
  n: number,
  noise: (i: number) => number = () => 0
): {
  gdpval: Record<string, number>;
  profiles: Record<string, { briefcase?: number; coding?: number }>;
} {
  const gdpval: Record<string, number> = {};
  const profiles: Record<string, { briefcase?: number; coding?: number }> = {};
  for (let i = 0; i < n; i++) {
    const b = 800 + i * 40;
    gdpval[`m${i}`] = 200 + 0.9 * b + noise(i);
    profiles[`m${i}`] = { briefcase: b };
  }
  return { gdpval, profiles };
}

describe('fitGdpEstimator', () => {
  it('recovers an exact line', () => {
    const { gdpval, profiles } = world(30);
    const est = fitGdpEstimator(gdpval, profiles);
    expect(est).not.toBeNull();
    expect(est!.slope).toBeCloseTo(0.9, 6);
    expect(est!.intercept).toBeCloseTo(200, 4);
    expect(est!.pairs).toBe(30);
    expect(est!.rho).toBeCloseTo(1, 6);
  });

  it('is robust against an outlier (Theil-Sen, not least squares)', () => {
    const { gdpval, profiles } = world(60);
    gdpval.m59 = 300; // one wildly wrong pair at the top
    const est = fitGdpEstimator(gdpval, profiles)!;
    expect(est.slope).toBeCloseTo(0.9, 2);
    expect(estimateGdp(est, 1000)).toBeCloseTo(1100, -1);
  });

  it('counts only slugs that carry both values', () => {
    const { gdpval, profiles } = world(30);
    delete gdpval.m0; // no gdpval
    profiles.m1 = { coding: 900 }; // no briefcase
    gdpval.extra = 1500; // gdpval without a profile
    profiles.extra2 = { briefcase: 1500 }; // profile without gdpval
    expect(fitGdpEstimator(gdpval, profiles)!.pairs).toBe(28);
  });

  it('ignores a non-positive gdpval (a negative AA row is not a measurement to fit)', () => {
    const { gdpval, profiles } = world(30);
    gdpval.m5 = -50;
    expect(fitGdpEstimator(gdpval, profiles)!.pairs).toBe(29);
  });

  it(`stands down below ${MIN_ESTIMATE_PAIRS} pairs`, () => {
    const { gdpval, profiles } = world(MIN_ESTIMATE_PAIRS - 1);
    expect(fitGdpEstimator(gdpval, profiles)).toBeNull();
    const ok = world(MIN_ESTIMATE_PAIRS);
    expect(fitGdpEstimator(ok.gdpval, ok.profiles)).not.toBeNull();
  });

  it(`stands down when the rank correlation is below ${MIN_ESTIMATE_RHO}`, () => {
    // alternating +-400 noise on a 1200-wide range: r well below 0.9
    const { gdpval, profiles } = world(30, (i) => (i % 2 ? 400 : -400));
    expect(fitGdpEstimator(gdpval, profiles)).toBeNull();
  });

  it('stands down when the briefcase values do not vary (no slope to fit)', () => {
    const { gdpval } = world(30);
    const profiles: Record<string, { briefcase: number }> = {};
    for (const k of Object.keys(gdpval)) profiles[k] = { briefcase: 1000 };
    expect(fitGdpEstimator(gdpval, profiles)).toBeNull();
  });

  it('ignores prototype keys and non-finite values', () => {
    const { gdpval, profiles } = world(30);
    (profiles as Record<string, unknown>).bad = { briefcase: Number.NaN };
    gdpval.bad = 1200;
    expect(fitGdpEstimator(gdpval, profiles)!.pairs).toBe(30);
  });
});

describe('estimateGdp', () => {
  it('evaluates the line', () => {
    expect(estimateGdp({ intercept: 200, slope: 0.9, pairs: 30, rho: 1 }, 1000)).toBe(1100);
  });
});

describe('formatEstimatorLine', () => {
  const est = { intercept: 187, slope: 0.946, pairs: 77, rho: 0.9701 };
  it('says what the line rests on and how many models use it', () => {
    expect(formatEstimatorLine(est, 3)).toBe(
      'GDPval estimate: Briefcase line over 77 rated models (rank correlation 0.97), 3 models estimated (shown as ~score)'
    );
    expect(formatEstimatorLine(est, 1)).toContain('1 model estimated');
  });
  it('is absent when there is no trusted line', () => {
    expect(formatEstimatorLine(null, 0)).toBeNull();
  });
});
