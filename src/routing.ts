// src/routing.ts
// Routing logic for the pi-model-router

import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type {
  Group,
  Config,
  Cache,
  RateLimit,
  ModelWithLimits,
  GroupResolution,
  GroupPool,
} from './types.ts';
import { isCapabilityColumn } from './types.ts';
import { PROVIDER_MAP } from './providers.ts';
import { explainBestRanking } from './rank-explain.ts';
import {
  getM,
  lookupGdp,
  getMatchedSlug,
  billingTier,
  effCost,
  lookupPrice,
  calculateScore,
  lookupCapability,
  hasCapabilityData,
  lookupContextWindow,
} from './metrics.ts';
import { normalizeModelId } from './slug-matcher.ts';
import { isExcluded, globMatcher } from './exclude.ts';
import { isAgentCapableRef } from './agent-capability.ts';
import { isBlocked } from './model-blocklist.ts';
import { VIRTUAL_PROVIDER, VIRTUAL_MODEL_ID } from './virtual-selection.ts';
import { demoteUnhealthy, isUnhealthy } from './model-health.ts';
import { isDebugEnabled, debugLogOnce } from './logger.ts';
import { filterByBudget } from './budget.ts';
import { pacedProviders } from './budget-pacing.ts';
import { isRefLimited, refLimitSecs } from './rate-limit.ts';
import {
  currentSessionId,
  emptyRouterTurnState,
  SessionStore,
  type RouterTurnState,
} from './turn-state.ts';

/**
 * Pick ONE representative ref per GDPval-slug cluster, in first-occurrence
 * order. Within a cluster the representative is chosen by:
 *   (1) non-limited beats rate-limited (a usable sibling must not be hidden
 *       behind a temporarily throttled top-ranked alias), then
 *   (2) canonical beats alias — the ref whose normalized id equals its matched
 *       slug (e.g. mistral-medium-3.5 ≡ mistral-medium-3-5) wins over -latest
 *       and dated snapshots, which are aliases that point at it, then
 *   (3) first by rank (highest-priority in the input order) as a stable tie.
 *
 * Refs with no matched slug each form their own singleton cluster (key = the
 * ref itself) and pass through unchanged, so unmatched models are never
 * collapsed together.
 *
 * This collapses the noise the 2026-09-20 design targets — a group no longer
 * lists mistral-medium-latest, mistral-medium-3.5 AND mistral-medium-2604 as
 * three separate models when they all resolve to the same GDPval slug
 * mistral-medium-3-5.
 */
export function pickSlugClusterRepresentatives(
  refs: string[],
  isLimited: (ref: string) => boolean
): string[] {
  const canonical = (ref: string): boolean => {
    const slug = getMatchedSlug(ref);
    if (!slug) return false;
    const modelId = ref.split('/').pop() ?? ref;
    return normalizeModelId(modelId) === normalizeModelId(slug);
  };

  const representative = new Map<string, string>();
  const order: string[] = [];

  for (const ref of refs) {
    const key = getMatchedSlug(ref) ?? ref;
    const existing = representative.get(key);
    if (existing === undefined) {
      representative.set(key, ref);
      order.push(key);
      continue;
    }
    // (1) non-limited beats limited
    if (isLimited(existing) && !isLimited(ref)) {
      representative.set(key, ref);
      continue;
    }
    if (!isLimited(existing) && isLimited(ref)) continue;
    // (2) canonical beats alias (both same limited-state here)
    if (!canonical(existing) && canonical(ref)) {
      representative.set(key, ref);
      continue;
    }
    // (3) keep the first-ranked (no change)
  }

  return order.map((key) => representative.get(key)!);
}

// ── Shared group filters (A1 consolidation) ─────────────────────────────────

/**
 * Resolves the billing mode for a provider ref's provider: the per-provider
 * override in `cfg.providers[..].billing` wins over the PROVIDER_MAP default,
 * falling back to 'pay_per_token' when neither is known.
 */
function billingFor(cfg: Config, prov: string): string {
  return cfg.providers?.[prov]?.billing ?? PROVIDER_MAP[prov]?.billing ?? 'pay_per_token';
}

/**
 * Explicitly pay_per_token (cfg override or PROVIDER_MAP). Unlike
 * {@link billingFor}, an unknown provider is NOT token-based here, so it can
 * never be admitted as "free" into a $0 group.
 */
function isTokenBased(cfg: Config, prov: string): boolean {
  return (cfg.providers?.[prov]?.billing ?? PROVIDER_MAP[prov]?.billing) === 'pay_per_token';
}

/**
 * Per-ref data the group gates read. The live and display paths use the
 * metrics module; the persist path passes the values it already computed
 * per model (see filterModelsForGroup), so both apply the SAME rules.
 */
export interface GroupFilterLookups {
  gdp(ref: string): number | null;
  cost(ref: string): number | 'unknown';
  price(ref: string): { input: number | 'unknown'; output: number | 'unknown' } | null;
  contextWindow(ref: string): number | null;
  isFree(ref: string): boolean;
}

/**
 * The score-column gate a model fails in group `g`, or null when it passes
 * both (or neither is configured). `require_score_column` is checked first, so
 * a model without any value is reported by it rather than by `min_score`.
 * Both gates stand down while no model has a value for the column (scrape
 * never ran or drifted): an empty group would be worse than an unranked one.
 * Shared by applyGroupFilters (live, display, persist) and detectGroup.
 */
function scoreColumnGateFailure(
  ref: string,
  g: Group
): 'require_score_column' | 'min_score' | null {
  const column = g.score_by;
  if (!isCapabilityColumn(column) || !hasCapabilityData(column)) return null;
  const value = lookupCapability(ref, column);
  if (g.require_score_column && value === null) return 'require_score_column';
  if (g.min_score != null && g.min_score > 0 && (value === null || value < g.min_score))
    return 'min_score';
  return null;
}

/** Whether `ref` is listed in its provider's `free_models` (prefixed or bare). */
function inFreeModelsList(cfg: Config, ref: string): boolean {
  const prov = ref.split('/')[0];
  const list = cfg.providers?.[prov]?.free_models;
  if (!list?.length) return false;
  const bare = ref.slice(prov.length + 1);
  return list.includes(ref) || list.includes(bare);
}

function liveGroupFilterLookups(cfg: Config): GroupFilterLookups {
  return {
    gdp: lookupGdp,
    cost: effCost,
    price: lookupPrice,
    contextWindow: lookupContextWindow,
    // Same definition as buildModelsWithMetadata's isFreeModel (persist
    // path). Registry-first via lookupPrice/effCost: a scan placeholder
    // cost_per_m of 0 must not make a registry-priced model "free".
    isFree: (ref): boolean => {
      // TERMINAL :free tag only (Sourcery PR #74) — a mid-string `:free`
      // (e.g. vendor/x:free-v2) is a paid variant and must not enter a $0 group.
      if (ref.endsWith(':free') || inFreeModelsList(cfg, ref)) return true;
      const price = lookupPrice(ref);
      if (price !== null && price.input === 0 && price.output === 0) return true;
      return effCost(ref) === 0 && isTokenBased(cfg, ref.split('/')[0]);
    },
  };
}

/**
 * Whether a model may enter a `max_cost: 0` group ("costs nothing per call").
 *
 * Two disjoint admissions:
 *   1. LOCAL daemon models (PROVIDER_MAP[prov].local — ollama, lm-studio):
 *      $0 variable cost. Admitted by PROVIDER DEFINITION, not by cost:
 *      PROVIDER_MAP bills ollama as 'subscription', and while the ADR-0025
 *      B2 rule gives cloud subscription refs a small positive stand-in
 *      cost (eps x list price), that is an ORDERING stand-in, not a real
 *      price — neither the billing label nor the effective cost can tell
 *      a local daemon from a paid subscription. Only the provider-level
 *      `local` flag does.
 *   2. Genuinely free TOKEN-BASED models (:free tags, free_models lists,
 *      $0 prices): admitted only when the provider is pay_per_token, which
 *      keeps cloud subscription models (real money) out.
 *
 * Fail-open is deliberately NOT applied: an unknown provider is neither
 * local nor token-based, so it stays out of the $0 groups.
 */
function admitsZeroCostGroup(ref: string, isFree: boolean, cfg: Config): boolean {
  const prov = ref.split('/')[0];
  if (PROVIDER_MAP[prov]?.local) return true;
  return isFree && isTokenBased(cfg, prov);
}

/** Optional behaviour of {@link applyGroupFilters}. */
export interface GroupFilterOptions {
  /**
   * Run the pct gates (default true). The persisted group list switches them
   * off (ADR-0040 Decision 5).
   */
  pctGates?: boolean;
  /**
   * The wider candidate pool the pct base is taken over when `refs` is only a
   * membership list (`g.models`). Default: `refs` itself.
   */
  poolRefs?: string[];
}

/**
 * The refs a group's ELIGIBILITY gates leave — every gate except the quality
 * floors and the relative caps. This is the base of the pct gates
 * (ADR-0040 Decision 3): a floor never shapes it, so the result does not
 * depend on the order of the quality gates.
 */
export function eligiblePool(
  refs: string[],
  g: Group,
  cfg: Config,
  dedup: boolean = false,
  dedupFn?: (refs: string[]) => string[],
  lookups: GroupFilterLookups = liveGroupFilterLookups(cfg)
): string[] {
  return applyGroupFilters(
    refs,
    { ...g, min_gdpval: 0, min_gdpval_pct: 0, max_gdpval_pct: 0, min_score: 0, min_score_pct: 0 },
    cfg,
    dedup,
    dedupFn,
    lookups,
    undefined,
    { pctGates: false }
  );
}

/**
 * The GDPval floor of a group as one absolute number: its `min_gdpval`, or
 * the stricter of that and what `min_gdpval_pct` resolves to over `pool` (an
 * {@link eligiblePool}). A pct floor that stands down (small pool,
 * non-positive best) adds nothing.
 */
export function resolvedMinGdpval(g: Group, pool: string[], lookups: GroupFilterLookups): number {
  const absolute = g.min_gdpval ?? 0;
  const pct = g.min_gdpval_pct;
  if (pct == null || pct <= 0) return absolute;
  const base = pctGateBase(pool.map((ref) => lookups.gdp(ref)));
  return base === null ? absolute : Math.max(absolute, (pct / 100) * base);
}

/** Fewer scored refs than this and the pct gates stand down (ADR-0040 Decision 4). */
const PCT_GATE_MIN_POOL = 3;

/**
 * The best value the pct gates of one column are computed against, or null
 * when they must stand down: fewer than {@link PCT_GATE_MIN_POOL} scored refs,
 * or a best value <= 0 (`pct x max` of a negative max lies ABOVE the max, so
 * the gate would admit nobody; AA Elo can be negative).
 */
function pctGateBase(values: Array<number | null>): number | null {
  const scored = values.filter((v): v is number => v !== null);
  if (scored.length < PCT_GATE_MIN_POOL) return null;
  const best = Math.max(...scored);
  return best > 0 ? best : null;
}

/**
 * Applies the method-independent group filters to a candidate list.
 *
 * This is the single group-gate rule set (A1, ADR-0010) for all three
 * group-candidate paths: {@link Router.resolveGroup} (live selection),
 * {@link Router.getTopModels} (display), and the persist path
 * (`filterModelsForGroup` and the static-model loop in `collectGroupModels`,
 * src/dynamic-config.ts). The persist path passes its own per-model values
 * via `lookups`; live and display read the metrics module. Method-specific
 * sorting, health demotion, budget filtering, rate-limit splitting,
 * static-model preservation, and persistence stay in the callers.
 *
 * Filter order (matters for correctness, not just performance). The
 * ELIGIBILITY gates come first; the pool they leave is the base of the
 * relative (pct) gates (ADR-0040):
 *   - exclude_providers  — drop whole providers (group-level override)
 *   - exclude_models     — drop model refs: exact, or glob (`*` = any run, as in exclude.models)
 *   - dedup (optional)   — same-slug clusters before the gates
 *   - agent-capability tier — curated non-agent families (see
 *       src/agent-capability.ts) drop out of EVERY group; the prompt
 *       classifier chain never passes through here and keeps them
 *   - require_score_column (opt-in) — drop models without a value in the
 *       group's own capability column
 *   - max_cost           — total cost cap
 *   - max_cost_per_m     — per-million input-price cap
 *   - min_context_length — context window floor
 *   - max_gdpval         — absolute upper tier boundary
 *  then the QUALITY gates, independent of each other:
 *   - min_gdpval, min_gdpval_pct, max_gdpval_pct (GDPval ≥ / ≤ threshold)
 *   - min_score, min_score_pct (opt-in) — floor on the score_by column
 *
 * INPUT CONTRACT: `refs` are provider/id strings; `g` is the group config;
 * `cfg` is the live Config (for per-provider billing overrides). `dedup` is
 * optional and, when true, runs `dedupFn` (live/display: dedupByModelIdentity).
 * The persist path collapses clusters itself (collapseSameSlugClusters)
 * before calling this and passes `dedup: false`.
 *
 * OUTPUT CONTRACT: returns a NEW filtered array (does not mutate input).
 *
 * SIDE EFFECTS: none. Pure w.r.t. the lookups. The optional `onDrop`
 * recorder is told every ref a gate removes and the gate's name (the
 * group-decision debug log, Phase 0); it never changes the result.
 *
 * INVARIANTS:
 *   - `max_cost: 0` admits only local providers and genuinely free
 *     token-based models (admitsZeroCostGroup). Cloud subscription models
 *     stay out: the ADR-0025 B2 rule prices them at eps x list price
 *     (positive), and even an unpriced one (constant fallback) must not
 *     slip in — admission is by definition, not by cost sign.
 *   - `max_cost > 0`: free models pass; unknown cost is kept for
 *     subscription/local (sunk cost) and dropped for pay_per_token.
 *   - `max_cost_per_m`: local and free token-based models pass; everything
 *     else needs a concrete price under the cap, so a subscription model
 *     without a price drops out.
 *   - `min_gdpval` / `min_context_length`: a null value fails a positive
 *     threshold (strict null-fails semantics). The pct gates fail it too while
 *     they run; when they stand down (pool < 3 scored refs, best <= 0) they
 *     admit everything.
 */
export function applyGroupFilters(
  refs: string[],
  g: Group,
  cfg: Config,
  dedup: boolean = false,
  dedupFn?: (refs: string[]) => string[],
  lookups: GroupFilterLookups = liveGroupFilterLookups(cfg),
  onDrop?: (ref: string, gate: string) => void,
  opts: GroupFilterOptions = {}
): string[] {
  const pctGates = opts.pctGates !== false;
  let c = refs;
  const L = lookups;
  // Every gate filters through this, so the drop recorder sees exactly what
  // the gate removed — no parallel re-implementation of the rules.
  const gate = (name: string, keep: (ref: string) => boolean): string[] =>
    c.filter((ref) => {
      const kept = keep(ref);
      if (!kept) onDrop?.(ref, name);
      return kept;
    });

  // 1. exclude_providers
  if (g.exclude_providers?.length) {
    c = gate('exclude_providers', (ref) => !g.exclude_providers!.includes(ref.split('/')[0]));
  }
  // 2. exclude_models
  if (g.exclude_models?.length) {
    const excluded = g.exclude_models.map((p): ((ref: string) => boolean) =>
      p.includes('*') ? globMatcher(p) : (ref: string): boolean => ref === p
    );
    c = gate('exclude_models', (ref) => !excluded.some((matches) => matches(ref)));
  }
  // 3. Same-provider same-slug dedup — BEFORE the quality/cost/context
  //    gates (2026-09-20). The gates must act on the CANONICAL cluster
  //    representative, not on whichever fake-priced alias survives them:
  //    previously max_cost dropped the honest registry-priced twin
  //    (zai-glm-5-3, $1.4) first, so the dedup only ever saw the
  //    cost_per_m-0 scan aliases and kept those — capped groups displayed
  //    and routed the dishonest variant. With dedup first, a capped group
  //    either keeps the honest model or drops the whole cluster.
  //    Quality gates are slug-based (same slug = same score), so running
  //    dedup before them cannot change their outcomes.
  if (dedup && dedupFn) {
    const kept = dedupFn(c);
    if (onDrop) {
      const keptSet = new Set(kept);
      for (const ref of c) if (!keptSet.has(ref)) onDrop(ref, 'dedup');
    }
    c = kept;
  }
  // 3b. Agent-capability tier: curated non-agent families (small/code/audio
  // models that pass GDPval floors but cannot carry main-agent work — the
  // 2026-09-27 incidents; see src/agent-capability.ts for the evidence).
  // CONFIG-DRIVEN via cfg.non_agent_model_prefixes (the same key for all
  // users, set in the user layer — nothing ships, ADR-0025 Phase D;
  // absent/empty = explicitly off). Floor-INDEPENDENT
  // and group-independent: without this, simple stays a zoo door and
  // standard/code_complex keep magistral-small (665). The prompt classifier
  // chain does not pass through applyGroupFilters, so classification keeps
  // these models.
  c = gate('non_agent', (ref) => isAgentCapableRef(ref, cfg.non_agent_model_prefixes));
  // ADR-0040: the ELIGIBILITY gates run first (require_score_column, the cost
  // caps, the context floor, the absolute cap) — the pool they leave is the
  // base of the pct gates. No floor, absolute or relative, ever shapes the
  // base, so the result does not depend on the order of the quality gates.
  //
  // 4c. require_score_column — opt-in (rule in scoreColumnGateFailure,
  //     shared with detectGroup): a model with no value in the group's
  //     own score_by capability column does not belong in this category
  //     (owner decision 2026-10-31). Reads the SAME metrics-module mirror as
  //     the ranking, so live, display and persist agree. Stands down when no
  //     model at all has a value for the column (scrape never ran or
  //     drifted): an empty group would be worse than an unranked one.
  c = gate(
    'require_score_column',
    (ref) => scoreColumnGateFailure(ref, g) !== 'require_score_column'
  );
  // 5. max_cost. `max_cost: 0` admits only local and genuinely free
  //    token-based models (admitsZeroCostGroup) — a cloud subscription model
  //    carries the rule's positive stand-in cost (ADR-0025 B2) and must
  //    NOT slip in, not even the unpriced constant-fallback shape.
  //    For a positive cap, free models pass and unknown cost is billing-aware
  //    (subscription/local = sunk cost → keep; pay_per_token → drop).
  if (g.max_cost !== undefined) {
    c = gate('max_cost', (ref) => {
      const isFree = L.isFree(ref);
      if (g.max_cost === 0) return admitsZeroCostGroup(ref, isFree, cfg);
      if (isFree) return true;
      const cost = L.cost(ref);
      if (cost === 'unknown') return billingFor(cfg, ref.split('/')[0]) !== 'pay_per_token';
      return cost <= g.max_cost!;
    });
  }
  // 6. max_cost_per_m. Local and genuinely free token-based models pass
  //    (their per-call price is $0). Everything else needs a concrete price
  //    under the cap — a subscription model without a registry price drops
  //    out (owner decision, ADR-0010).
  if (g.max_cost_per_m !== undefined) {
    c = gate('max_cost_per_m', (ref) => {
      if (admitsZeroCostGroup(ref, L.isFree(ref), cfg)) return true;
      const price = L.price(ref);
      if (!price || typeof price.input !== 'number' || price.output === 'unknown') return false;
      return price.input <= g.max_cost_per_m!;
    });
  }
  // 7. min_context_length (strict: unknown context window fails the gate,
  //    mirroring min_gdpval's null-fails semantics — never silently admit a
  //    model whose capacity is unverified into a group that *needs* a large
  //    context window). Absent/0 means "no context-length gate".
  if (g.min_context_length != null && g.min_context_length > 0) {
    c = gate('min_context_length', (ref) => {
      const cw = L.contextWindow(ref);
      return cw !== null && cw >= g.min_context_length!;
    });
  }
  // 4b. max_gdpval — the upper tier boundary (ADR-0023). Mirrors
  // min_gdpval's strict null-fails semantics: a null (unscored) GDPval
  // fails a positive cap. Absent/0/undefined = no upper bound. Keeps
  // top-tier models out of groups they would dominate via the `best`
  // method's score convergence (owner decision 2026-10-04). Part of the
  // eligibility pool: a model the group may never route to must not set
  // the base of a relative floor (ADR-0040 Decision 3).
  if (g.max_gdpval != null && g.max_gdpval > 0) {
    c = gate('max_gdpval', (ref) => {
      const v = L.gdp(ref);
      return v !== null && v <= g.max_gdpval!;
    });
  }

  // The quality gates. Each is independent (ADR-0040 Decision 1): a model
  // must pass every one that is configured.
  // The base of the pct gates: this pool, or — when the caller narrows `refs`
  // to a membership list (a group's `models`) — the same eligibility gates run
  // over the wider `opts.poolRefs`, so live, display and the snapshot agree on
  // the threshold (ADR-0040 Decision 3).
  const wantsPct = [g.min_gdpval_pct, g.max_gdpval_pct, g.min_score_pct].some((p) => (p ?? 0) > 0);
  const pool =
    pctGates && wantsPct && opts.poolRefs
      ? eligiblePool(opts.poolRefs, g, cfg, dedup, dedupFn, lookups)
      : c;
  // Percentage gates read the pool's best value in their column. Stand down
  // (admit everything) on a small pool or a non-positive best value; the
  // persist path never runs them (ADR-0040 Decisions 4 and 5).
  const pctGate = (
    name: string,
    pct: number | undefined,
    read: (ref: string) => number | null,
    keep: (v: number, threshold: number) => boolean
  ): void => {
    if (!pctGates || pct == null || pct <= 0) return;
    const base = pctGateBase(pool.map((ref) => read(ref)));
    if (base === null) return;
    const threshold = (pct / 100) * base;
    c = gate(name, (ref) => {
      const v = read(ref);
      return v !== null && keep(v, threshold);
    });
  };
  // 4. min_gdpval <= 0 means "no quality gate" — pass everything through (matches
  // the historical filterByQualityMin guard against min <= 0). A null score
  // (unscored model) fails a STRICT positive threshold; this is the fix for
  // the 13/148-style collapse where unscored models leaked past the gate via
  // the old `return filtered.length ? filtered : refs` fallback.
  if (g.min_gdpval != null && g.min_gdpval > 0) {
    c = gate('min_gdpval', (ref) => {
      const v = L.gdp(ref);
      return v !== null && v >= g.min_gdpval!;
    });
  }
  pctGate(
    'min_gdpval_pct',
    g.min_gdpval_pct,
    (ref) => L.gdp(ref),
    (v, t) => v >= t
  );
  pctGate(
    'max_gdpval_pct',
    g.max_gdpval_pct,
    (ref) => L.gdp(ref),
    (v, t) => v <= t
  );
  // 4d. min_score — the floor on the group's score_by column. Strict like
  //     min_gdpval: a model without a value fails a positive floor.
  c = gate('min_score', (ref) => scoreColumnGateFailure(ref, g) !== 'min_score');
  const column = g.score_by;
  if (isCapabilityColumn(column) && hasCapabilityData(column)) {
    pctGate(
      'min_score_pct',
      g.min_score_pct,
      (ref) => lookupCapability(ref, column),
      (v, t) => v >= t
    );
  }

  return c;
}

// ── Fallback-group cascade ────────────────────────────────────────────────

/**
 * Global fallback order used when a group has no (or exhausted) configured
 * `fallback_groups`. Coarsest tiers first, cheapest/local last.
 */
export const FALLBACK_GROUP_ORDER: readonly string[] = [
  'planning',
  'design',
  'code_complex',
  'standard',
  'simple',
];

/**
 * Resolves the next group to try when every candidate in `currentGroup` has
 * failed. Prefers the group's configured `fallback_groups` (from
 * router-config.json) over the global {@link FALLBACK_GROUP_ORDER} — this
 * allows per-group fallback chains like code_complex → [planning, standard,
 * simple] instead of always walking the hardcoded order. Falls through to
 * the global order when `fallback_groups` is unset, empty, or every entry
 * in it is either unknown or already visited.
 *
 * `visited` excludes groups already tried in this cascade. The auto-generated
 * `fallback_groups` lists are a full ordering over every group, which
 * routinely produces mutual references (e.g. code_complex's first pick is
 * planning, and planning's first pick is code_complex). Without skipping
 * already-visited groups, two groups that both fail recurse into each other
 * forever and blow the stack.
 */
export function getFallbackGroup(
  currentGroup: string,
  modelGroups: Record<string, Group>,
  visited: ReadonlySet<string>
): string | null {
  const g = modelGroups[currentGroup];
  if (g?.fallback_groups?.length) {
    for (const fb of g.fallback_groups) {
      if (modelGroups[fb] && !visited.has(fb)) return fb;
    }
    // If no configured fallback groups exist in config, fall through to
    // the global order below.
  }
  const idx = FALLBACK_GROUP_ORDER.indexOf(currentGroup);
  if (idx === -1) return null;
  for (let i = idx + 1; i < FALLBACK_GROUP_ORDER.length; i++) {
    const group = FALLBACK_GROUP_ORDER[i];
    if (modelGroups[group] && !visited.has(group)) return group;
  }
  return null;
}

/**
 * Is `ref` one of the router's own virtual group-provider models (e.g.
 * 'trivial/trivial', 'dynamic/dynamic')?
 * registerGroupProviders() registers one per group so Pi's model picker /
 * --model flag can select a group as the active model. These virtual models
 * have no GDPval and no cost of their own — the price a group model declares
 * is borrowed from the model it last served (for Pi's cache warming,
 * src/cache-warming.ts) or {0,0} before that — so they must be excluded
 * both as resolution candidates (allDiscoveredRefs) and from cost
 * diagnostics (the "unknown cost" scan log), where they would otherwise
 * pollute the list with routing artefacts the user can neither price nor
 * exclude. The `router/dynamic` virtual selection model counts too: Pi lists
 * it as available, and routing a turn to it would recurse into the router's
 * own route() (docs/plans/2026-11-21-virtual-models-migration.md, step 2).
 */
export function isVirtualGroupRef(ref: string, groupNames: ReadonlySet<string>): boolean {
  const slash = ref.indexOf('/');
  if (slash === -1) return false;
  const provider = ref.slice(0, slash);
  const modelId = ref.slice(slash + 1);
  if (provider === VIRTUAL_PROVIDER && modelId === VIRTUAL_MODEL_ID) return true;
  return groupNames.has(provider) && modelId === provider;
}

// ── Routing Logic ─────────────────────────────────────────────────────────

/**
 * Manages routing for model groups
 */
export class Router {
  private cfg: Config;
  private cache: Cache;
  private limits: Map<string, RateLimit>;
  private rrCounters: Record<string, number> = {};
  /**
   * Marks the start of a new turn. Called from the turn_start hook BEFORE
   * any stream opens — the driving ref is not known yet, so the pin is not
   * set here; it is set by the first setCurModel() of the turn.
   */
  noteTurnStart(turnStartMs: number): void {
    if (typeof turnStartMs === 'number' && turnStartMs > this.turn.turnBoundaryAt) {
      this.turn.turnBoundaryAt = turnStartMs;
    }
  }

  setCurModel(model: string): void {
    this.turn.curModel = model;
    this.turn.curModelAt = Date.now();
    // Pin the FIRST stream ref of the turn as its driver. Later (nested)
    // setCurModel calls update curModel but leave the pin alone. Without a
    // turn_start (turnBoundaryAt 0) the very first ref of the session is
    // pinned; the stale guard in getTurnDriverRef() keeps such a pin from
    // matching once a real turnStart is passed, so this fails open.
    if (this.turn.turnDriverAt === 0 || this.turn.turnDriverAt < this.turn.turnBoundaryAt) {
      this.turn.turnDriverRef = model;
      this.turn.turnDriverAt = this.turn.curModelAt;
    }
  }

  /**
   * The turn's driving ref — the model the turn is actually driven by,
   * immune to nested delegation streams overwriting the current ref.
   * With turnStartMs: '' when the pin predates the turn (nothing has
   * streamed yet this turn), which
   * callers must treat as "unknown" and fail open on. Without
   * turnStartMs: the last pinned ref.
   */
  getTurnDriverRef(turnStartMs?: number): string {
    if (
      typeof turnStartMs === 'number' &&
      turnStartMs > 0 &&
      this.turn.turnDriverAt < turnStartMs
    ) {
      return '';
    }
    return this.turn.turnDriverRef;
  }

  /**
   * The factual stream ref (the candidate actually streaming, e.g.
   * 'mistral/zai-glm-5-3' after a HINT → tactical) — set by the stream
   * orchestrator on every successful stream open.
   *
   * With turnStartMs: the ref ONLY when it was set during the CURRENT turn
   * (curModelAt >= turnStartMs). A ref left over from a previous turn
   * returns '' — stale refs must never mark the current model as
   * expensive for Layer-1 blocking. Without turnStartMs: the last ref
   * (status-line display use).
   */
  getCurModel(turnStartMs?: number): string {
    if (typeof turnStartMs === 'number' && turnStartMs > 0 && this.turn.curModelAt < turnStartMs) {
      return '';
    }
    return this.turn.curModel;
  }
  private sessionCtx: ExtensionContext | null = null;

  /**
   * The turn fields (active group, factual ref, driving-model pin, turn
   * boundary) are per SESSION: in-process subagent sessions share this Router,
   * and each must keep its own pin (docs/plans/2026-11-07-session-keyed-turn-state.md).
   * index.ts passes ONE store to every Router it builds, so a Router
   * replacement no longer drops them; a standalone Router owns its store.
   */
  private readonly turnStates: SessionStore<RouterTurnState>;

  private get turn(): RouterTurnState {
    return this.turnStates.forSession(currentSessionId());
  }

  constructor(
    cfg: Config,
    cache: Cache,
    limits: Map<string, RateLimit>,
    turnStates: SessionStore<RouterTurnState> = new SessionStore(emptyRouterTurnState)
  ) {
    this.turnStates = turnStates;
    this.cfg = cfg;
    this.cache = cache;
    this.limits = limits;
  }

  setSessionCtx(ctx: ExtensionContext | null): void {
    this.sessionCtx = ctx;
  }

  /**
   * Point the router at a new cache object.
   *
   * index.ts REPLACES its `cache` variable on every reload path (loadCache,
   * saveCache) and notifies metrics and the rate-limit manager.
   * The router was never notified, so it kept reading the object it was
   * constructed with — discovered models, exclude lookups, dedup and health
   * data all silently went stale for the rest of the session. Every place
   * that reassigns index.ts's cache must call this.
   */
  updateCache(cache: Cache): void {
    this.cache = cache;
  }

  // ── Model Discovery ─────────────────────────────────────────────────────

  /**
   * Apply the global exclude rules to a list of refs. Delegates to
   * src/exclude.ts so the live /router table reflects the same filtering
   * as generateDynamicConfig.
   */
  private applyExcludes(refs: string[]): string[] {
    if (!this.cfg.exclude) return refs;
    return refs.filter(
      (ref) => !isExcluded(ref, { rules: this.cfg.exclude!, cfg: this.cfg, cache: this.cache })
    );
  }

  /**
   * Returns all discovered model references
   */
  allDiscoveredRefs(): string[] {
    const refs = new Set<string>();

    // ALWAYS include models from Pi's model registry if available
    // This is the primary source of truth for available models
    if (this.sessionCtx?.modelRegistry) {
      for (const model of this.sessionCtx.modelRegistry.getAvailable()) {
        refs.add(`${model.provider}/${model.id}`);
      }
    } else if (this.cache.available_models) {
      // Fallback to cached models if no session context
      for (const m of this.cache.available_models) {
        refs.add(`${m.provider}/${m.id}`);
      }
    }

    // Also include free models from configuration (e.g., openrouter free tier)
    // These might not be in the registry but are available via the provider.
    // Bug 2026-10-06 (review finding 1, the fifth free_models consumer):
    // credential gate — a free_models entry only counts when Pi can actually
    // authenticate the provider (ModelRuntime.hasConfiguredAuth, the same
    // synchronous signal the other admission gates use). This resolver feeds
    // groups WITHOUT an explicit models list, so without the gate a keyless
    // user's trivial/simple groups still ranked dead openrouter/* refs in the
    // pre-scan window. Fail-open: a registry that cannot answer keeps the
    // pre-fix behavior instead of silently emptying the pool.
    // Reach-through to the private ModelRuntime (verified against pi 1.5.0):
    // the RUNTIME overload answers hasConfiguredAuth(providerId); the public
    // facade overload takes a Model.
    const runtime = (
      this.sessionCtx?.modelRegistry as unknown as {
        runtime?: { hasConfiguredAuth?: (providerId: string) => boolean };
      }
    )?.runtime;
    const canAnswerAuth = typeof runtime?.hasConfiguredAuth === 'function';
    for (const [provId, provConfig] of Object.entries(this.cfg.providers ?? {})) {
      if (provConfig.free_models && Array.isArray(provConfig.free_models)) {
        if (canAnswerAuth && !runtime?.hasConfiguredAuth?.(provId)) continue;
        for (const freeModel of provConfig.free_models) {
          refs.add(freeModel);
        }
      }
    }

    // Exclude the router's own virtual group-provider models (e.g.
    // 'trivial/trivial', 'dynamic/dynamic').
    // registerGroupProviders() registers one of these per group so Pi's
    // model picker / --model flag can select a group as the active model
    // (README: "You select `dynamic` group"). Pi's registry surfaces them
    // via getAvailable(), so without this filter a group could select
    // ITSELF as its own top candidate — e.g. resolve('simple') picking
    // 'simple/simple', which has no real cost/gdpval and shows as a
    // circular "simple/simple" entry in /router (regression 2026-09-10).
    // Filtering here (not by omitting the registration) keeps the group
    // selectable as an entry point while excluding it as a resolution
    // candidate.
    const groupNames = new Set(Object.keys(this.cfg.model_groups));
    for (const ref of refs) {
      if (isVirtualGroupRef(ref, groupNames)) refs.delete(ref);
    }

    // Honour the user's explicit --models/enabledModels scoping (pi-ai 0.83.0+).
    // Without this, the router could route to a model the user deliberately
    // excluded from the session. Empty scopedModels means no scoping is
    // configured, so every discovered ref stays eligible.
    const scoped = this.sessionCtx?.scopedModels;
    if (scoped && scoped.length > 0) {
      const allowed = new Set(scoped.map((s) => `${s.model.provider}/${s.model.id}`));
      for (const ref of refs) {
        if (!allowed.has(ref)) refs.delete(ref);
      }
    }

    // Apply global exclude rules (paid OpenRouter models, *fable*, etc.)
    // so the live /router table matches generateDynamicConfig output.
    let result = [...refs];
    if (this.cfg.exclude) {
      result = this.applyExcludes(result);
    }
    // Learned blocklist (ADR-0008): runtime only. Deliberately not inside
    // isExcluded, which the persist path also calls — a block baked into the
    // persisted config would outlive its 7-day TTL.
    return result.filter((ref) => !isBlocked(this.cache, ref));
  }

  // ── Filtering ─────────────────────────────────────────────────────────────

  /**
   * Filters models by budget availability (subscription providers)
   * Uses cached budget info for synchronous operation
   */
  filterByBudget(refs: string[]): string[] {
    // Delegate to the single source of truth in budget.ts.
    if (!this.cache.budget_cache) return refs;
    return filterByBudget(refs, {
      providers: this.cfg.providers,
      budget_cache: this.cache.budget_cache,
    });
  }

  /**
   * Filters models by availability (not rate-limited). (The per-key-index
   * exhausted_keys check was removed with ADR-0022 — multi-key rotation no
   * longer exists, so nothing writes that map anymore.)
   */
  filterAvailable(refs: string[]): string[] {
    return refs.filter((r) => !this.isLimited(r));
  }

  // REMOVED (mutation triage Batch 1, 2026-10-05): filterByQualityPct and
  // filterByQualityMin had ZERO callers anywhere (the ADR-0023 round
  // replicated their semantics inline in applyGroupFilters instead of
  // calling them). Dead code — deleted per AGENTS.md §7. The
  // min_gdpval / min_gdpval_pct gates live in applyGroupFilters.

  // ── Sorting ───────────────────────────────────────────────────────────────

  /**
   * Sorts models by various methods
   * For 'best', multi-metric scoring is used
   */
  sortBy(models: string[], method: string, taskType?: string): string[] {
    const s = [...models];
    if (method === 'min_latency')
      return s.sort((a, b) => getM(a).avg_latency_ms - getM(b).avg_latency_ms);
    if (method === 'max_throughput')
      return s.sort((a, b) => getM(b).throughput_tps - getM(a).throughput_tps);
    if (method === 'min_cost') return this.sortByMinCost(s);
    if (method === 'min_cost_if_all_priced') return this.sortByMinCostIfAllPriced(s);
    if (method === 'max_gdpval') return s.sort((a, b) => getM(b).gdpval - getM(a).gdpval);
    if (method === 'best') return this.sortBest(s, taskType);
    if (method === 'billing_preference') return this.sortByBillingPreference(s);
    // 'roundrobin' and unrecognized methods: input order preserved.
    // (The explicit `if (method === 'roundrobin') return s;` was removed as
    // redundant — behaviorally identical to this fall-through; mutation
    // triage Batch 1, 2026-10-05.)
    return s;
  }

  /**
   * 'best' ranking. With a capability column (score_by 'briefcase', 'coding'
   * or 'reasoning') the candidates split in two: models WITH a profile value for
   * that column are ranked on it, models WITHOUT one rank after all of them,
   * on GDPval among themselves. Scoring an unprofiled model by its GDPval
   * inside a column ranking mixed two scales (the coding column runs 130-250
   * points above GDPval for the same model) and let a model with no measured
   * evidence outrank profiled ones — owner decision 2026-10-26. Without a
   * column, or when nothing is profiled, this is the plain GDPval ranking.
   * calculateScore keeps its own gdpval fallback; only the ranking changes.
   */
  private sortBest(models: string[], taskType?: string): string[] {
    const column = isCapabilityColumn(taskType) ? taskType : null;
    if (column === null) return this.rankByScore(models, taskType);
    const profiled = models.filter((m) => lookupCapability(m, column) !== null);
    const unprofiled = models.filter((m) => lookupCapability(m, column) === null);
    // The unprofiled tail is STRICT GDPval order — no quality window, no
    // cost tiebreak. The window's premise ("within N % these are equally
    // good") is about measured scores; the tail has none, and letting the
    // cheaper-first rule reorder it broke the promised GDPval order
    // (review round on PR #75).
    return [...this.rankByScore(profiled, column), ...this.sortBy(unprofiled, 'max_gdpval')];
  }

  /** Score order plus the quality-equivalence window (ADR-0023) for one score column. */
  private rankByScore(models: string[], taskType?: string): string[] {
    const s = [...models];
    // Multi-metric scoring for 'best' method
    const scoreOf = (r: string): number => calculateScore(r, taskType, this.cfg);
    const sorted = s.sort((a, b) => scoreOf(b) - scoreOf(a));
    // Quality-equivalence window (ADR-0023): candidates within
    // cfg.best_quality_window of the group's best score are EQUALLY
    // GOOD — pick the cheapest first; cost ties break to the LOWER
    // score (least overkill). Without the window, score compression at
    // the top (opus-5-5 1900 vs sonnet-5-5 1844, −3%) made `best` always
    // converge on the most expensive model, and the provider-level
    // limit (all claude-bridge models share one 5h window) burned down
    // while the flat-fee subscription tank sat unused.
    const w = this.cfg.best_quality_window ?? 0;
    if (!(w > 0) || sorted.length < 2) return sorted;
    const floor = scoreOf(sorted[0]) * (1 - w);
    const pool = sorted.filter((m) => scoreOf(m) >= floor);
    if (pool.length < 2) return sorted;
    const inPool = new Set(pool);
    const rest = sorted.filter((m) => !inPool.has(m));
    pool.sort((a, b) => {
      const costA = effCost(a);
      const costB = effCost(b);
      // Unknown cost goes to the END of the pool (mirrors sortByMinCost).
      if (costA === 'unknown' && costB === 'unknown') return getM(a).gdpval - getM(b).gdpval;
      if (costA === 'unknown') return 1;
      if (costB === 'unknown') return -1;
      if (costA !== costB) return costA - costB;
      // Deliberate difference from sortByMinCost's tiebreak (higher score
      // first): within an equivalence window quality is EQUAL by
      // definition, so prefer the least-overkill (cheaper-tier) model —
      // sonnet-5-5 over opus-5-5 when the subscription price ties.
      return getM(a).gdpval - getM(b).gdpval;
    });
    return [...pool, ...rest];
  }

  /**
   * Sorts models by billing preference
   */
  sortByBillingPreference(
    refs: string[],
    billingPreference:
      | 'default'
      | 'local_first'
      | 'strict_local'
      | 'cloud_first'
      | 'local_before_payg' = 'default'
  ): string[] {
    // strict_local: local (tier 2) → free (tier 0) → subscription (tier 1)
    // → payg (tier 3). Unlike local_first (which keeps truly-free models
    // on top), strict_local puts the local daemon FIRST — for cheap groups
    // (simple) a prompt should hit the local Ollama daemon (best
    // latency, no quota burn), then free remote models, and only then
    // subscription models whose $0 nominal cost hides a hard time/token
    // limit (the pi-claude incident, 2026-09-26).
    const strictRank = (t: number): 0 | 1 | 3 | 2 => (t === 2 ? 0 : t === 0 ? 1 : t === 1 ? 2 : 3);
    // cloud_first: free (tier 0) → subscription (tier 1) → payg (tier 3) → local (tier 2) ALWAYS LAST.
    // For bulk_reader/code_writer — the local Ollama daemon is a last-resort fallback, not a default path
    // (2026-09-27, repeated GPU load / MLX-wedge incidents made the local daemon untrusted as a default hop).
    const cloudFirstRank = (t: number): 0 | 1 | 3 | 2 =>
      t === 0 ? 0 : t === 1 ? 1 : t === 3 ? 2 : 3;
    // local_before_payg: free (tier 0) → subscription (tier 1) → local (tier 2) → payg (tier 3).
    // For simple — keeps a free local fallback ahead of PAYG spend for the cheapest prompts, without ranking
    // local ahead of free/subscription like the old strict_local did. This IS the tier numbering itself, so it needs
    // no rank table of its own: it takes the `default` branch below (an identity table was removed as redundant —
    // nightly R1 mutation triage, 2026-10-07).
    const rank = (t: number): number => {
      switch (billingPreference) {
        case 'strict_local':
          return strictRank(t);
        case 'local_first':
          // Rank local (2) level with free (0), ahead of subscription (1).
          return t === 2 ? 0.5 : t;
        case 'cloud_first':
          return cloudFirstRank(t);
        default:
          return t;
      }
    };
    return [...refs].sort((a, b) => {
      const ta = billingTier(a),
        tb = billingTier(b);
      const ra = rank(ta);
      const rb = rank(tb);
      if (ra !== rb) return ra - rb;
      // Within subscription tier, prefer lower rate-limit pressure first, then cost
      if (ta === 1) {
        const pa = this.limitSecs(a),
          pb = this.limitSecs(b);
        if (pa !== pb) return pa - pb;
      }
      const costA = effCost(a);
      const costB = effCost(b);
      // Handle 'unknown' costs - treat them as equal, fall through to gdpval tiebreaker
      if (costA !== 'unknown' || costB !== 'unknown') {
        if (costA === 'unknown') return 1; // unknown costs go to the end
        if (costB === 'unknown') return -1;
        if (costA !== costB) return costA - costB;
      }
      // Cost ties (e.g. all $0.0 subscription/local models) would otherwise fall
      // through to Array.sort's stable order, i.e. registry insertion order — not
      // a ranking. Prefer higher-quality models when cost cannot discriminate.
      return getM(b).gdpval - getM(a).gdpval;
    });
  }

  /**
   * Sorts models by minimum cost
   * Models with unknown costs are sorted to the end
   */
  sortByMinCost(refs: string[]): string[] {
    return [...refs].sort((a, b) => {
      const costA = effCost(a);
      const costB = effCost(b);

      // Handle 'unknown' costs - treat them as equal and sort by GDPval as tiebreaker
      if (costA === 'unknown' && costB === 'unknown') {
        return getM(b).gdpval - getM(a).gdpval;
      }
      if (costA === 'unknown') return 1; // unknown costs go to the end
      if (costB === 'unknown') return -1;

      // Both have known costs
      const diff = costA - costB;
      if (diff !== 0) return diff;
      // Tiebreaker: higher GDPval first
      return getM(b).gdpval - getM(a).gdpval;
    });
  }

  /**
   * Sorts models by minimum cost, leaving unknown-cost models at the end.
   *
   * Despite the name, there is no "if all priced" precondition left: the
   * original implementation flipped the WHOLE list to best-gdpval ordering
   * as soon as a single model had 'unknown' effCost, so "cheapest first"
   * silently became "strongest first" and put pi-claude/claude-sonnet-5
   * (gdpval 1603) on rank 1 of the trivial group, routing trivial prompts
   * to the most expensive subscription model (found by a live /router
   * scan, 2026-09-26). It is now a plain sortByMinCost call — priced
   * models keep their cost ordering, unknown-cost models sort last, and
   * cost ties break on gdpval.
   */
  sortByMinCostIfAllPriced(refs: string[]): string[] {
    return this.sortByMinCost(refs);
  }

  // ── Resolution ────────────────────────────────────────────────────────

  /**
   * Resolves a model group to a single selected model + ordered candidate list,
   * with cascading fallback to the group's `fallback_groups`.
   *
   * RESPONSIBILITY: the public entry point for "which model should answer this
   * prompt, for a named group". Handles the dynamic-group short-circuit (the
   * dynamic group is resolved at prompt time by the classifier hook, not here)
   * and the fallback cascade — but delegates the per-group candidate
   * building to {@link resolveGroup}.
   *
   * INPUT CONTRACT: `name` must be a key in `cfg.model_groups`. The group's
   * own `fallback_groups` (if any) are tried in order after the primary group
   * returns no usable candidates. Cycles in fallback_groups are the caller's
   * responsibility to prevent (auto-generated lists include every group, so
   * mutual references are common — resolved by the `visited` set in
   * driveStream, NOT here).
   *
   * OUTPUT CONTRACT: returns `{ selected, candidates }` for the first
   * group (primary or fallback) that yields a usable candidate list, or
   * `null` if every group in the cascade is empty. `selected` is
   * `candidates[0]`. Every non-null result also carries `group` (the group
   * whose candidates served) and `requestedGroup` (the name passed in), so
   * consumers can see a cascade. "Usable" (health-aware cascade, Sourcery PR #67
   * round): if the primary group's best candidate is UNHEALTHY (model-health
   * failure streak), the fallback chain is searched for the first group
   * with a HEALTHY best candidate; the unhealthy primary is kept only when
   * no group in the chain offers one (fail-open — better a failing model
   * than none; health self-decays after HEALTH_DECAY_MS, 15 min, so the
   * primary returns to duty on its own).
   *
   * SIDE EFFECTS: none directly. {@link resolveGroup} reads/writes rate-limit
   * state, budget cache, and model-health state via the shared modules.
   *
   * INVARIANTS:
   *   - `method: 'dynamic'` groups always return `null` here (never selected
   *     via this path).
   *   - A non-null result is the primary group's result if the primary group
   *     had candidates AND its best candidate is healthy; fallback groups
   *     are otherwise consulted (empty pool, or unhealthy best candidate).
   *
   * Uses multi-metric scoring for 'best' method (via resolveGroup).
   */
  resolve(name: string): GroupResolution | null {
    const g = this.cfg.model_groups[name];
    if (!g) return null;

    // Dynamic group is handled by the hook, not here
    if (g.method === 'dynamic') return null;

    // Try primary group first.
    const result = this.resolveGroup(g, name);

    // Health-aware cascade (Sourcery PR #67 round): demoteUnhealthy keeps
    // unhealthy models in the pool, so a pool whose only candidate is
    // unhealthy used to be served as-is — with the Phase 1.4 tactical floor
    // the pool is a singleton (the subscription tank), and an unhealthy
    // tank kept receiving every code_complex request while callers only
    // escaped via in-turn failover. The owner-approved rule is chain-first:
    // prefer the first HEALTHY selection across the fallback chain; keep
    // the unhealthy primary only when nothing healthy exists anywhere
    // (fail-open). Health self-decays (HEALTH_DECAY_MS, 15 min) — no death
    // spiral, the tank returns to duty automatically.
    if (result && !isUnhealthy(this.cache, result.selected)) {
      result.requestedGroup = name;
      return result;
    }

    // Cascading fallback to fallback_groups (empty pool OR unhealthy best)
    for (const fbGroupName of g.fallback_groups ?? []) {
      const fbGroup = this.cfg.model_groups[fbGroupName];
      if (!fbGroup) continue;
      const fbResult = this.resolveGroup(fbGroup, fbGroupName);
      if (!fbResult) continue;
      // Stamp the requested name; the fallback's own serving group
      // (fbResult.group) is preserved. Mutate the fresh result, never spread
      // it — pool is a lazy getter and spreading would eagerly build the
      // decision-time pool.
      fbResult.requestedGroup = name;
      if (!result) return fbResult; // primary empty — old behavior, first non-empty wins
      if (!isUnhealthy(this.cache, fbResult.selected)) return fbResult; // primary unhealthy — first HEALTHY fallback wins
    }

    // Unhealthy primary kept when no healthy alternative exists (fail-open)
    if (result) result.requestedGroup = name;
    return result;
  }

  /**
   * Deduplicate model refs that refer to the SAME underlying model.
   * Models that match the same GDPval slug (via LLM or slug-matcher) are
   * the same model — e.g. mistral-medium-2604, mistral-medium-latest, and
   * mistral-medium-3-5 are all the same model. Keep only the best one
   * (highest priority by current sort order = first occurrence).
   *
   * Dedup granularity: same slug from DIFFERENT providers is NOT a duplicate
   * (mistral-zai/glm-5-2 and mistral/glm-5-2 both stay — different providers
   * offering the same model, useful for failover). Only same provider +
   * same slug collapses to the best ref.
   */
  private dedupByModelIdentity(refs: string[]): string[] {
    const seen = new Map<string, string>(); // provider:slug → best ref
    const result: string[] = [];
    for (const ref of refs) {
      const slug = getMatchedSlug(ref);
      if (slug) {
        // Same slug + same provider = duplicate (different version of same model)
        const provider = ref.split('/')[0];
        const key = `${provider}:${slug}`;
        const existing = seen.get(key);
        if (existing) {
          // Already have this model — keep the BETTER variant.
          // Prefer versioned (e.g. mistral-medium-2604) over -latest,
          // because -latest is an alias that changes when a new version is
          // released, while the versioned ID stays reproducible.
          if (this.isBetterModelVariant(ref, existing)) {
            // Replace the existing entry with the better variant
            const idx = result.indexOf(existing);
            if (idx !== -1) result[idx] = ref;
            seen.set(key, ref);
          }
          continue;
        }
        seen.set(key, ref);
      }
      result.push(ref);
    }
    return result;
  }

  /**
   * Cluster candidates that resolve to the SAME GDPval slug so they end up
   * ADJACENT in the list, without changing the relative order of different
   * slugs (a slug's cluster is inserted at the position of its first, i.e.
   * best-ranked, occurrence).
   *
   * WHY: dedupByModelIdentity deliberately keeps cross-provider duplicates
   * of the same model (e.g. mistral/zai-glm-5-2, mistral-zai/zai-glm-5-2,
   * openrouter/z-ai/glm-5.2:free all match slug glm-5-2) — that's useful
   * variability, not noise. But nothing GUARANTEES those duplicates stay
   * adjacent after sorting/tie-breaking, so a failover walk isn't reliably
   * "try every provider of this model before moving to a different model".
   * This pass makes that guarantee explicit.
   *
   * ORDERING WITH HEALTH: must run BEFORE demoteUnhealthy, not after.
   * demoteUnhealthy partitions into healthy-first/unhealthy-last and
   * preserves order WITHIN each partition — so composing as
   * `demoteUnhealthy(coalesceBySlug(refs))` clusters same-slug entries
   * within each health partition separately. A persistently broken
   * candidate never jumps back to the front just because a healthy sibling
   * with the same slug ranks well; the reverse order would defeat health
   * tracking entirely.
   */
  private coalesceBySlug(refs: string[]): string[] {
    const order: string[] = [];
    const groups = new Map<string, string[]>();
    for (const ref of refs) {
      // Unmatched refs (no slug) each get their own singleton group, keyed
      // by the ref itself, so they pass through unchanged and unclustered.
      const key = getMatchedSlug(ref) ?? ref;
      let group = groups.get(key);
      if (!group) {
        group = [];
        groups.set(key, group);
        order.push(key);
      }
      group.push(ref);
    }
    const result: string[] = [];
    for (const key of order) result.push(...groups.get(key)!);
    return result;
  }

  /**
   * Determine if a model ref is a BETTER variant than another.
   * Used by dedupByModelIdentity to pick the best among duplicates.
   *
   * Preference order (highest first), per the 2026-09-20 design
   * (docs/plans/2026-09-20-latest-alias-slug-matching-design.md):
   * 1. Canonical — the ref whose normalized id equals its matched GDPval slug
   *    (e.g. mistral-medium-3.5 ≡ mistral-medium-3-5). This is the REAL
   *    versioned name; aliases like -latest and dated snapshots point at it.
   * 2. Dated snapshot (e.g. mistral-medium-2604): a reproducible alias that
   *    pins a specific version.
   * 3. Explicit version name (e.g. mistral-medium-3-5): versioned but not the
   *    GDPval slug form.
   * 4. -latest (rolling alias): least preferred — changes when a new version
   *    is released, so it is not reproducible.
   */
  private isBetterModelVariant(ref: string, than: string): boolean {
    const refModel = ref.split('/').pop() ?? ref;
    const thanModel = than.split('/').pop() ?? than;
    const refScore = this.modelVariantPreference(refModel, getMatchedSlug(ref));
    const thanScore = this.modelVariantPreference(thanModel, getMatchedSlug(than));
    return refScore > thanScore;
  }

  /**
   * Score a model variant by preference (higher = better to keep).
   * 4 = canonical (id ≡ GDPval slug), 3 = dated snapshot, 2 = version name,
   * 1 = -latest alias, 0 = no version marker and unmatched.
   */
  private modelVariantPreference(modelId: string, slug: string | null): number {
    // Canonical: the ref IS the GDPval slug (e.g. mistral-medium-3.5 ≡
    // mistral-medium-3-5 after normalization). This is the real versioned
    // name that every alias (-latest, dated snapshot) points at.
    if (slug && normalizeModelId(modelId) === normalizeModelId(slug)) return 4;
    // -latest suffix = rolling alias, least preferred (changes on new release)
    if (/-(latest|preview)$/i.test(modelId)) return 1;
    // Date suffix (YYMM or YYYYMMDD) = dated snapshot alias, reproducible
    if (/-(?:\d{4}|\d{6}|\d{8})$/i.test(modelId)) return 3;
    // Version number (e.g. -3.5, -3-5, -5-2) = explicit version name
    if (/[-.]\d/i.test(modelId)) return 2;
    // No version marker at all
    return 0;
  }

  /**
   * Budget pacing (task-type-balancing Phase 4): refs of a provider that is
   * AHEAD of its declared `providers.<p>.budget` pace move to the END of the
   * candidate list (behind every on-pace candidate), preserving their
   * relative order. A rank penalty, never an exclusion — a paced provider
   * stays available for failover when nothing on-pace can serve the group.
   * Applied on the LIVE selection path only (resolveGroup); the display
   * path (getTopModels) keeps showing the method's own ranking — the live
   * pacing effect is observable in the Phase 0 group-decision debug line
   * ('[paced]'). Runs before demoteUnhealthy so a failing model still
   * ranks behind everything, paced or not.
   */
  private paceDemote(refs: string[]): string[] {
    // A stable partition; with nothing paced it is the identity order, so no
    // fast-path guard is needed (nightly R2: both former guards were
    // equivalent mutants — removing them changed no observable result).
    const paced = pacedProviders(this.cfg, this.cache.usage_log);
    const isPaced = (ref: string): boolean => paced.has(ref.split('/')[0]);
    return [...refs.filter((r) => !isPaced(r)), ...refs.filter(isPaced)];
  }

  /**
   * Builds the ordered candidate list for ONE group, applying the group's raw
   * cost constraints (max_cost / max_cost_per_m).
   *
   * RESPONSIBILITY: the per-group candidate builder used by the live selection
   * path ({@link resolve}). Builds the ordered candidate list for a single
   * group, applying exclude rules → min_gdpval floor → budget availability →
   * dedup by model identity → cost constraints → sort by the group's method.
   * One of the three group-candidate paths (A1) — the live selection path. The
   * display path ({@link getTopModels}) and the snapshot path
   * (generateDynamicConfig) are the other two. (A fourth path,
   * resolveGroupWithCostTier, was removed with the cost-tier system.)
   *
   * INPUT CONTRACT: `g` is a single group config. `g.models`, if present, is an
   * ALLOW-LIST (only those refs considered), NOT a priority list — this is the
   * opposite of generateDynamicConfig's use of `g.models`.
   *
   * OUTPUT CONTRACT: `{ selected, candidates }` ordered by `g.method`, or
   * `null` if no model fits. `selected` is `candidates[0]`.
   *
   * SIDE EFFECTS: reads rate-limit state, budget cache (via {@link filterBudget}),
   * and model-health (demoteUnhealthy). Does NOT mutate them.
   *
   * INVARIANTS:
   *   - Deduplicated by model identity (versioned variants win over -latest).
   *   - `max_cost` with unknown cost: included iff provider is NOT pay_per_token
   *     (subscription/local = sunk cost), excluded for pay_per_token (genuinely
   *     unknown price). This handling must be preserved on consolidation.
   *   - Unhealthy models demoted to the end, after healthy candidates.
   */
  private resolveGroup(g: Group, name: string): GroupResolution | null {
    // When a group has an explicit models list, use only those models.
    // Fall back to allDiscoveredRefs() for groups without an explicit list.
    // This matches getTopModels() behavior for consistency.
    let c: string[];
    if (g.models?.length) {
      c = this.allDiscoveredRefs().filter((ref) => g.models!.includes(ref));
    } else {
      c = this.allDiscoveredRefs();
    }

    // Shared method-independent filters (A1): exclude_providers, exclude_models,
    // dedup, min_gdpval/pct, max_cost, max_cost_per_m. Unknown-cost handling is
    // billing-aware (subscription/local kept, payg dropped) — see
    // applyGroupFilters INVARIANTS.
    // Group-decision debug log (Phase 0): record what each gate dropped. Only
    // collected when the line will actually be written — resolveGroup runs
    // on every routed prompt.
    const drops: Array<[string, string]> | null = isDebugEnabled() ? [] : null;
    const onDrop = drops
      ? (ref: string, gate: string): void => {
          drops.push([ref, gate]);
        }
      : undefined;
    c = applyGroupFilters(
      c,
      g,
      this.cfg,
      true,
      (r) => this.dedupByModelIdentity(r),
      undefined,
      onDrop,
      // The pct base is the whole discovered pool, not the `models` list:
      // display (getTopModels) ignores that list, and the two must agree.
      { poolRefs: this.allDiscoveredRefs() }
    );

    // Filter by budget availability (subscription providers)
    // This ensures we only use models with remaining tokens in their window
    const beforeBudget = c;
    c = this.filterByBudget(c);
    if (drops && c.length !== beforeBudget.length) {
      const kept = new Set(c);
      for (const ref of beforeBudget) if (!kept.has(ref)) drops.push([ref, 'budget']);
    }
    const beforeRank = c;

    // Deduplicate: remove models that are the SAME underlying model
    // (e.g. mistral-medium-2604 and mistral-medium-latest both match
    // slug mistral-medium-3-5 — keep only the first one)

    // Sorting.
    //
    // Health demotion runs as part of ranking, BEFORE any top_k truncation.
    // Order matters: slicing first can leave a window that contains only
    // unhealthy models, and demoting within an already-broken subset merely
    // reorders it — the same failing model still ends up at rank 0, which is
    // exactly what health tracking exists to prevent.
    // Coalesce before demoteUnhealthy so same-slug variants are adjacent
    // and stay together when health demotion splits into healthy/unhealthy buckets.
    const rank = (refs: string[]): string[] =>
      demoteUnhealthy(this.cache, this.paceDemote(this.coalesceBySlug(refs)));

    if (g.method === 'best') {
      // Multi-metric scoring for 'best' method. The third arg is the group's
      // score_by column (ADR-0023 round 2): 'briefcase'/'coding'/'reasoning'
      // rank by the AA capability columns, anything else (absent, 'gdpval', legacy group
      // names) by the global GDPval — the exact pre-round behavior.
      c = rank(this.sortBy(c, 'best', g.score_by ?? 'gdpval'));
    } else if (g.method === 'tiered') {
      // Quality-gated + billing preference
      c = rank(this.sortByBillingPreference(c, g.billing_preference));
    } else if (g.method === 'pipeline' && g.pipeline) {
      for (const step of g.pipeline) {
        c = rank(this.sortBy(c, step.method, name));
        if (step.top_k && step.top_k < c.length) c = c.slice(0, step.top_k);
      }
    } else if (g.method === 'roundrobin') {
      const i = (this.rrCounters[name] ?? 0) % c.length;
      this.rrCounters[name] = i + 1;
      c = rank([...c.slice(i), ...c.slice(0, i)]);
    } else {
      // 'min_cost_if_all_priced' and any other sortBy method: the generic
      // pass-through dispatches identically (the former explicit branch was
      // removed as redundant — sortBy(c, g.method) is behaviorally the same
      // for it; mutation triage Batch 4, 2026-10-05).
      c = rank(this.sortBy(c, g.method, name));
      if (g.top_k && g.top_k < c.length) c = c.slice(0, g.top_k);
    }

    if (drops) {
      const kept = new Set(c);
      for (const ref of beforeRank) if (!kept.has(ref)) drops.push([ref, 'top_k']);
      debugLogOnce(`group-decision:${name}`, this.formatGroupDecision(name, g, c, drops));
    }

    if (c.length === 0) return null;
    // The decision-time pool is only read by the logging path (the resolve
    // glue, and only when logPool is set) — build it lazily so plain
    // resolutions (registration, /router, tools) don't pay for the
    // paced-provider scan plus a score per candidate (merge review
    // 2026-11-01, Minor). The getter memoizes, so repeated reads are free.
    const res: GroupResolution = { selected: c[0], candidates: c, group: name };
    let poolMemo: GroupPool | undefined;
    Object.defineProperty(res, 'pool', {
      enumerable: true,
      configurable: true,
      get: () => (poolMemo ??= this.groupPool(name, g, c)),
    });
    return res;
  }

  /**
   * The ranked candidates of a resolution as structured data (route 2 of
   * the pool replay): the same values formatGroupDecision prints — gdp,
   * effective cost, the 'best' score, and the state flags. Attached to
   * every GroupResolution so the resolve glue can record the decision-time
   * pool in the decision log. Refs and numbers only, never prompt text.
   */
  private groupPool(name: string, g: Group, ranked: string[]): GroupPool {
    const paced = pacedProviders(this.cfg, this.cache.usage_log);
    return {
      group: name,
      method: g.method,
      candidates: ranked.map((ref) => {
        const gdp = lookupGdp(ref);
        const cost = effCost(ref);
        const flags: string[] = [];
        if (isUnhealthy(this.cache, ref)) flags.push('unhealthy');
        if (this.isLimited(ref)) flags.push('limited');
        if (paced.has(ref.split('/')[0])) flags.push('paced');
        return {
          ref,
          gdp: gdp ?? null,
          cost: cost === 'unknown' ? null : cost,
          ...(g.method === 'best'
            ? { score: calculateScore(ref, g.score_by ?? 'gdpval', this.cfg) }
            : {}),
          flags,
        };
      }),
    };
  }

  /**
   * One debug line per group decision (Phase 0 of the task-type-balancing
   * plan): the ranked candidates as resolveGroup returns them, with the
   * values the ranking used, and every dropped ref with the gate that
   * dropped it. Logged via debugLogOnce, so an unchanged decision is not
   * repeated on every prompt.
   */
  private formatGroupDecision(
    name: string,
    g: Group,
    ranked: string[],
    drops: Array<[string, string]>
  ): string {
    const fmt = (v: number): string => String(Number(v.toPrecision(4)));
    const paced = pacedProviders(this.cfg, this.cache.usage_log);
    const candidates = ranked.map((ref, i) => {
      const gdp = lookupGdp(ref);
      const cost = effCost(ref);
      let s = `${i + 1}. ${ref} gdp=${gdp ?? 'none'} cost=${cost === 'unknown' ? 'unknown' : fmt(cost)}`;
      if (g.method === 'best')
        s += ` score=${fmt(calculateScore(ref, g.score_by ?? 'gdpval', this.cfg))}`;
      if (isUnhealthy(this.cache, ref)) s += ' [unhealthy]';
      if (this.isLimited(ref)) s += ' [limited]';
      if (paced.has(ref.split('/')[0])) s += ' [paced]';
      return s;
    });
    const excluded = drops.map(([ref, gate]) => `${ref}=${gate}`);
    return (
      `[routing] group=${name} method=${g.method} candidates: ${candidates.join(' | ') || '(none)'}` +
      ` || excluded: ${excluded.join(', ') || '(none)'}`
    );
  }

  // ── Group Detection ─────────────────────────────────────────────────────

  /**
   * Detects the group for a model reference based on GDPval thresholds. The
   * session's own group (pin, served group) is not this method's: it lives
   * in the branch state and sessionGroupOf names it (migration plan step 5
   * removed the Router's copy, which went stale on a switch to a concrete
   * model).
   */
  detectGroup(ref: string): string | null {
    // With dynamic model discovery, detect group based on GDPval thresholds
    const gdpval = lookupGdp(ref);
    // One discovery pass per call, shared by every pct-floored group.
    let discoveredRefs: string[] | null = null;
    const discovered = (): string[] => (discoveredRefs ??= this.allDiscoveredRefs());

    // Check groups by GDPval threshold (highest first). A pct floor counts as
    // the absolute floor it resolves to on the group's own pool (ADR-0040
    // Decision 6); with no usable pool it contributes none.
    const groupsByThreshold = Object.entries(this.cfg.model_groups)
      .filter(([_, g]) => g.method !== 'dynamic')
      .map(([name, g]) => ({ name, g, floor: this.effectiveMinGdpval(g, discovered) }))
      .sort((a, b) => b.floor - a.floor);

    if (gdpval !== null) {
      for (const { name, g, floor } of groupsByThreshold) {
        if (gdpval < floor) continue;
        // The label follows the pool: a model the group's score-column gates
        // refuse (require_score_column / min_score) is not a member, whatever
        // its GDPval says (Sourcery PR #80 round). Only those two gates are
        // consulted here — this method stays a GDPval-tier approximation for
        // everything else (cost caps, context floors).
        if (scoreColumnGateFailure(ref, g) !== null) continue;
        return name;
      }
    }

    // Fallback: return lowest tier that has no min_gdpval requirement
    for (const name of ['simple', 'standard', 'code_complex', 'planning', 'design']) {
      const g = this.cfg.model_groups[name];
      if (g && this.effectiveMinGdpval(g, discovered) <= 0) {
        return name;
      }
    }

    return null;
  }

  /**
   * The GDPval floor of a group as an absolute number: its `min_gdpval`, or
   * the stricter of that and the value `min_gdpval_pct` resolves to over the
   * group's eligible pool (the pool the live gates leave before any floor,
   * ADR-0040 Decision 3). A pct floor that stands down (small pool,
   * non-positive best) adds nothing.
   */
  private effectiveMinGdpval(g: Group, discovered: () => string[]): number {
    if (!(g.min_gdpval_pct! > 0)) return g.min_gdpval ?? 0;
    const lookups = liveGroupFilterLookups(this.cfg);
    const pool = eligiblePool(
      discovered(),
      g,
      this.cfg,
      true,
      (r) => this.dedupByModelIdentity(r),
      lookups
    );
    return resolvedMinGdpval(g, pool, lookups);
  }

  // ── Rate Limit ─────────────────────────────────────────────────────────────

  /**
   * Checks whether a reference is currently rate-limited.
   * Delegates to rate-limit.ts's isRefLimited — the single source of truth,
   * shared with RateLimitManager (both operate on the same underlying Map;
   * see rate-limit.ts's "Shared cooldown check" section for why this used
   * to be duplicated).
   */
  isLimited(ref: string): boolean {
    return isRefLimited(this.limits, ref);
  }

  /**
   * Returns the remaining seconds of the rate limit
   */
  limitSecs(ref: string): number {
    return refLimitSecs(this.limits, ref);
  }

  // ── Top Models ────────────────────────────────────────────────────────────

  /**
   * Returns the top-N models for a group, for DISPLAY only (the `/router` table).
   *
   * RESPONSIBILITY: feed the `/router <group>` and `/router` overview UI.
   * This is NOT the live selection path — {@link resolveGroup} decides which
   * model actually answers a prompt. getTopModels exists to show the
   * user what WOULD be picked, in display order. It is the second of the three
   * group-candidate paths (A1) — the display path. It historically diverged from the live paths (it
   * missed dedup, billing_preference, and the unknown-cost handling) — those
   * were reconciled in earlier sessions, but the structural duplication
   * remains: it re-implements the filter+sort pipeline instead of calling the
   * live resolvers. Consolidation pending.
   *
   * INPUT CONTRACT: `groupName` is a group key; `n` is the display cap (top N).
   * `g.models` is IGNORED here (unlike the live paths) — the display always
   * reflects allDiscoveredRefs() filtered by the group's criteria, never a
   * pinned allow-list, so newly-discovered models show up immediately even
   * before generateDynamicConfig rewrites dynamic.json. This is intentional:
   * the display should be live, the persisted file may be stale.
   *
   * OUTPUT CONTRACT: returns `{ ref, limited, rank }[]` capped at `n`, empty
   * array on unknown group or dynamic group. `rank` is 0-based display rank.
   * Unlike the live resolvers, this NEVER returns null — an empty group shows
   * as an empty table.
   *
   * SIDE EFFECTS: reads rate-limit state (isLimited → marks `limited: true` in
   * the result, and splits available/limited into two buckets). Does NOT
   * mutate any state.
   *
   * INVARIANTS:
   *   - Available (non-limited) models come first, then limited ones, so the
   *     display highlights what's actually usable right now.
   *   - Deduplicated by model identity, same as the live paths (this was the
   *     bug fixed in an earlier session — display showed every alias as a
   *     separate row even though live selection had deduped).
   *   - `method: 'dynamic'` groups return `[]` (they're resolved at prompt
   *     time by the classifier, not enumerable as a static list).
   */
  getTopModels(groupName: string, n: number): { models: ModelWithLimits[]; total: number } {
    const g = this.cfg.model_groups[groupName];
    if (!g) return { models: [], total: 0 };
    if (g.method === 'dynamic') return { models: [], total: 0 }; // resolved at prompt-time via classifier

    // Use all discovered models (from Pi's registry + free_models + cached)
    // Groups are filtered by min_gdpval and other criteria, not by explicit model lists.
    // This ensures /router reflects all available models dynamically.
    let c = this.allDiscoveredRefs();

    // Shared method-independent filters (A1): same pipeline as resolveGroup and
    // generateDynamicConfig. The display path previously diverged here — it
    // dropped ALL unknown-cost models, so `/router` showed models the live path
    // would keep (subscription/local = sunk cost). Now billing-aware, matching
    // the live resolver. Dedup runs here (display path dedups, like live).
    c = applyGroupFilters(c, g, this.cfg, true, (r) => this.dedupByModelIdentity(r)); // refs = the whole pool, so the pct base is the same as resolveGroup's

    if (g.method === 'best') {
      // Display mirrors the LIVE 'best' ranking, column included (ADR-0023
      // round 2) — the old 'max_gdpval' showed opus-first while live routing
      // (window + tiebreaks) actually picked sonnet, a confusing divergence.
      c = this.sortBy(c, 'best', g.score_by ?? 'gdpval');
    } else if (g.method === 'tiered') {
      c = this.sortByBillingPreference(c, g.billing_preference);
    } else if (g.method === 'pipeline' && g.pipeline) {
      for (let i = 0; i < g.pipeline.length; i++) {
        const step = g.pipeline[i];
        // Demote before the step's top_k slice — see resolveGroup for why.
        c = demoteUnhealthy(this.cache, this.sortBy(c, step.method));
        const isLastStep = i === g.pipeline.length - 1;
        if (step.top_k && step.top_k < c.length && !isLastStep) c = c.slice(0, step.top_k);
      }
    } else {
      // 'min_cost_if_all_priced' and any other sortBy method: the generic
      // pass-through dispatches identically (the former explicit
      // min_cost_if_all_priced branch was removed as redundant — same as in
      // resolveGroup; nightly R1 mutation triage, 2026-10-07).
      c = this.sortBy(c, g.method);
    }

    // Collapse cross-provider same-slug entries to ONE row. Users see "which
    // models are available", not "which providers offer which variant of
    // which model" — the latter is noise when all variants score identically.
    // The routing/failover path (resolveGroup's rank closure above) keeps all
    // variants internally, so failover still tries every provider in order
    // before moving to the next model.
    //
    // Pick the best representative per cluster: prefer a non-limited variant
    // (model is actually usable via that provider) over a higher-ranked but
    // limited one — otherwise a temporarily rate-limited top provider would
    // wrongly hide an available sibling behind the "limited" bucket. When all
    // variants of a slug are limited, any one serves as the representative —
    // it correctly lands in the limited bucket.
    c = this.coalesceBySlug(c);
    c = pickSlugClusterRepresentatives(c, (ref) => this.isLimited(ref));
    const avail = demoteUnhealthy(
      this.cache,
      c.filter((ref) => !this.isLimited(ref))
    );
    const limited = c.filter((ref) => this.isLimited(ref));
    const ranked = [...avail, ...limited];
    const total = ranked.length;
    // Display-only reasons for a `best` group; the order above is untouched.
    const column = g.score_by ?? 'gdpval';
    const why =
      g.method === 'best'
        ? explainBestRanking({
            ranked,
            scoreOf: (r) => calculateScore(r, column, this.cfg),
            costOf: (r) => effCost(r),
            isProfiled: (r) =>
              isCapabilityColumn(column) ? lookupCapability(r, column) !== null : true,
            // The ranked order demotes limited refs to the end and unhealthy
            // ones within the available block — the reason must not hand the
            // top-score label to a model the router would not stream to right
            // now (limited top scorer: the usable runner-up is 'top score').
            isDemoted: (r) => this.isLimited(r) || isUnhealthy(this.cache, r),
            window: this.cfg.best_quality_window,
          })
        : null;
    const models = ranked.slice(0, n).map((ref, i) => ({
      ref,
      limited: this.isLimited(ref),
      rank: i,
      ...(why?.has(ref) ? { why: why.get(ref) as string } : {}),
    }));
    return { models, total };
  }
}
