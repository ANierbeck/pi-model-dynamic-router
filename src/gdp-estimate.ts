// src/gdp-estimate.ts
// A GDPval estimate for models AA has not benchmarked on GDPval-AA, derived
// from their Briefcase column (docs/plans/2026-12-21-score-sources-for-new-models.md).

import type { Cache } from './types.ts';

/** A fitted line `gdpval = intercept + slope x briefcase` and the evidence behind it. */
export interface GdpEstimator {
  intercept: number;
  slope: number;
  /** Number of slugs that carry both values. */
  pairs: number;
  /** Spearman rank correlation of the pairs (robust against a mismatched pair). */
  rho: number;
}

/** Fewer pairs than this and the fit is not trusted. */
export const MIN_ESTIMATE_PAIRS = 20;
/** A weaker correlation than this and the fit is not trusted. */
export const MIN_ESTIMATE_RHO = 0.9;

function medianValue(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Ranks with ties sharing their average rank. */
function ranks(values: number[]): number[] {
  const order = values.map((v, i) => [v, i] as const).sort((a, b) => a[0] - b[0]);
  const out = new Array<number>(values.length);
  for (let i = 0; i < order.length; ) {
    let j = i;
    while (j + 1 < order.length && order[j + 1][0] === order[i][0]) j++;
    const rank = (i + j) / 2;
    for (let k = i; k <= j; k++) out[order[k][1]] = rank;
    i = j + 1;
  }
  return out;
}

function pearson(xs: number[], ys: number[]): number {
  const n = xs.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i] - mx) * (ys[i] - my);
    sxx += (xs[i] - mx) ** 2;
    syy += (ys[i] - my) ** 2;
  }
  return sxx === 0 || syy === 0 ? 0 : sxy / Math.sqrt(sxx * syy);
}

/**
 * Fits `gdpval = intercept + slope x briefcase` over the slugs that carry a
 * positive measured GDPval and a Briefcase value. Theil-Sen (median of the
 * pairwise slopes), so a single mismatched pair does not tilt the line. Null
 * (no estimate) on fewer than {@link MIN_ESTIMATE_PAIRS} pairs, a Spearman
 * rank correlation below {@link MIN_ESTIMATE_RHO}, or no spread in the Briefcase
 * values: an estimate that is not backed by the data is worse than none.
 */
export function fitGdpEstimator(
  gdpval: Record<string, number>,
  profiles: NonNullable<Cache['capability_profiles']>
): GdpEstimator | null {
  const xs: number[] = [];
  const ys: number[] = [];
  for (const [slug, profile] of Object.entries(profiles)) {
    const b = profile?.briefcase;
    const g = Object.hasOwn(gdpval, slug) ? gdpval[slug] : undefined;
    if (typeof b !== 'number' || !Number.isFinite(b)) continue;
    if (typeof g !== 'number' || !Number.isFinite(g) || g <= 0) continue;
    xs.push(b);
    ys.push(g);
  }
  if (xs.length < MIN_ESTIMATE_PAIRS) return null;
  const slopes: number[] = [];
  for (let i = 0; i < xs.length; i++) {
    for (let j = i + 1; j < xs.length; j++) {
      if (xs[j] !== xs[i]) slopes.push((ys[j] - ys[i]) / (xs[j] - xs[i]));
    }
  }
  if (slopes.length === 0) return null;
  const slope = medianValue(slopes);
  const intercept = medianValue(ys.map((y, i) => y - slope * xs[i]));
  const rho = pearson(ranks(xs), ranks(ys));
  if (!(rho >= MIN_ESTIMATE_RHO)) return null;
  return { intercept, slope, pairs: xs.length, rho };
}

/** The GDPval the fitted line gives for a Briefcase value. */
export function estimateGdp(estimator: GdpEstimator, briefcase: number): number {
  return estimator.intercept + estimator.slope * briefcase;
}

/** The one-line `/router` summary of what the estimate rests on. */
export function formatEstimatorLine(
  estimator: GdpEstimator | null,
  estimatedModels: number
): string | null {
  if (!estimator) return null;
  return `GDPval estimate: Briefcase line over ${estimator.pairs} rated models (rank correlation ${estimator.rho.toFixed(2)}), ${estimatedModels} model${estimatedModels === 1 ? '' : 's'} estimated (shown as ~score)`;
}
