// src/model-health.ts
// Per-model reliability tracking.
//
// WHY: ranking is purely quality-based (GDPval). A free model that returns an
// empty stream on every single request still outranks a slower-but-working
// paid model, because its GDPval score never changes. Once its short soft
// backoff expires it goes straight back to position 1 and the whole turn fails
// again. Users see "All N candidates failed" over and over.
//
// This module records consecutive failures per model ref and lets the router
// demote persistently broken models *within* a group — they are never removed,
// so a model always gets another chance once its failures decay.
//
// STATE LIVES IN THE CACHE OBJECT, NOT IN MODULE VARIABLES. esbuild bundles
// some modules twice (index.ts and routing.ts resolve them via different
// paths), so module-level state would silently diverge between the two
// instances. The cache is a single shared object reference, so keying off it
// is safe from that whole class of bug.

import type { Cache } from './types.ts';

interface HealthRecord {
  /** Consecutive failures since the last success. */
  fails: number;
  /** Timestamp (ms) of the most recent failure. */
  last_fail: number;
}

/** Failures older than this stop counting — every model gets a fresh chance. */
export const HEALTH_DECAY_MS = 15 * 60_000; // 15 minutes

/** At or above this many consecutive failures a model is considered unhealthy. */
export const UNHEALTHY_AT = 2;

type HealthKey = 'model_health' | 'classifier_health';

function store(cache: Cache, key: HealthKey = 'model_health'): Record<string, HealthRecord> {
  const c = cache as Cache & Partial<Record<HealthKey, Record<string, HealthRecord>>>;
  c[key] ??= {};
  return c[key];
}

/**
 * Records a failed request (empty response, timeout, rate limit) for a ref.
 */
export function recordModelFailure(cache: Cache, ref: string): void {
  recordFailure(store(cache), ref);
}

function recordFailure(h: Record<string, HealthRecord>, ref: string): void {
  const prev = h[ref];
  const fails = isStale(prev) ? 1 : (prev?.fails ?? 0) + 1;
  h[ref] = { fails, last_fail: Date.now() };
}

/**
 * Records a successful request — clears the failure streak entirely.
 */
export function recordModelSuccess(cache: Cache, ref: string): void {
  const h = store(cache);
  delete h[ref];
}

function isStale(rec: HealthRecord | undefined): boolean {
  if (!rec) return true;
  return Date.now() - rec.last_fail > HEALTH_DECAY_MS;
}

/**
 * Current consecutive-failure count for a ref, 0 if healthy or decayed.
 */
export function failureStreak(cache: Cache, ref: string): number {
  const rec = store(cache)[ref];
  return isStale(rec) ? 0 : rec.fails;
}

/**
 * True if the model has failed often enough recently that it should not be
 * tried before healthier alternatives.
 */
export function isUnhealthy(cache: Cache, ref: string): boolean {
  return failureStreak(cache, ref) >= UNHEALTHY_AT;
}

/**
 * Stable-sorts a ranked candidate list so healthy models come first, then
 * unhealthy ones ordered by fewest recent failures.
 *
 * The existing quality ordering is preserved inside each bucket — this only
 * moves persistently broken models out of the way, it never reorders working
 * ones and never drops a candidate.
 */
export function demoteUnhealthy(cache: Cache, refs: string[]): string[] {
  const healthy: string[] = [];
  const unhealthy: string[] = [];
  for (const ref of refs) {
    if (isUnhealthy(cache, ref)) unhealthy.push(ref);
    else healthy.push(ref);
  }
  if (!unhealthy.length) return refs;
  // Fewest failures first among the demoted ones; ties keep quality order.
  unhealthy.sort((a, b) => failureStreak(cache, a) - failureStreak(cache, b));
  return [...healthy, ...unhealthy];
}

// ── Classifier health ─────────────────────────────────────────────────────
//
// The lazy classifier chain (src/content-classifier.ts) learns which
// candidates keep failing, but in its OWN store. A model that is a poor
// classifier (it needs a `tools` array, it is slow) can be a fine chat model,
// and a classifier success must not wipe a routing failure streak — so the
// routing health above (read by Router.resolve) never hears about the lazy
// chain's classifier outcomes. (The scan-time probe, probeAndCache in
// src/classifier-cloud-probe.ts, still feeds routing health on a failed probe.)
// outcomes. Same decay and threshold as routing health.

/** Records a failed classification request for a ref (classifier store only). */
export function recordClassifierFailure(cache: Cache, ref: string): void {
  recordFailure(store(cache, 'classifier_health'), ref);
}

/** Records a successful classification — clears the classifier failure streak. */
export function recordClassifierSuccess(cache: Cache, ref: string): void {
  delete store(cache, 'classifier_health')[ref];
}

/** True when the ref failed classification often enough, recently enough, to skip it. */
export function isClassifierUnhealthy(cache: Cache, ref: string): boolean {
  const rec = store(cache, 'classifier_health')[ref];
  return !isStale(rec) && (rec?.fails ?? 0) >= UNHEALTHY_AT;
}
