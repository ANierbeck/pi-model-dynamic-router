// src/metrics.ts
// Metrics management for the pi-model-router
//
// ── GDPval: the SINGLE resolution pipeline (A2) ─────────────────────────
//
// GDPval scores come from THREE sources that answer TWO different questions.
// This module is the ONLY place that resolves both, so no other code may
// re-implement this merge (a second, drifted copy in src/model-matcher.ts
// was removed for exactly this reason — see its file header).
//
// Q1: "which GDPval SLUG does this model ref mean?" — resolveSlug()
//   Stage 0: model-map.yaml explicit override (mapLookup) — authoritative,
//            curated by hand; an explicit `null` means "exclude this model".
//   Stage 1: LLM-assisted match (setLlmMatches, cached in
//            cache.model_score_cache) — semantic fallback for vendor-
//            prefixed / renamed ids the map doesn't cover yet.
//   Stage 2a: exact normalized score-key match (matchSlugExact) — measured
//             data keeps priority over any estimate.
//   Stage 2b: strict exact capability-only match (matchSlugExactStrict) —
//             normalized form AND multi-part raw number tuple, with variant
//             veto and exclusion rules; wins over a fuzzy score-key match.
//   Stage 2c: algorithmic fuzzy matcher (slug-matcher.ts matchSlug) — cheap,
//             deterministic last resort.
//   Stage 3: capability-only fuzzy fallback for models AA has not benchmarked.
//
// Q2: "what SCORE does that slug have?" — the `gdpval` map (lookupGdp)
//   cfg.gdpval_builtin   (highest — our own curated overrides, e.g.
//                         mistral-medium-3-5:933; AA's scrape never has
//                         these slugs) always wins for a given slug.
//   cache.gdpval_scores  (scraped from Artificial Analysis + Ollama
//                         heuristic estimates) fills in everything else.
//   These two merge ADDITIVELY into the in-memory `gdpval` map (setConfig/
//   setCache: Object.assign, builtin applied last → wins on conflict).
//   Self-healing (see resolveSlug below) guards against setGdpval()'s
//   REPLACE semantics wiping builtins mid-session.
//
// model-map.yaml is NOT a score source — it only answers Q1. Conflating it
// with a "third score source" was the root of the original confusion; it
// always defers to the `gdpval` map (Q2) for the actual number.

import * as fs from 'node:fs';
import * as path from 'node:path';
import YAML from 'yaml';
import { errorLog } from './logger.ts';
import { valueAtLevel } from './effort-level.ts';
import { fitGdpEstimator, estimateGdp, type GdpEstimator } from './gdp-estimate.ts';
import type { EffortLevel } from './effort-level.ts';
import {
  CAPABILITY_COLUMNS,
  isCapabilityColumn,
  type CapabilityColumn,
  type Metrics,
  type Config,
  type Cache,
} from './types.ts';
import { norm, baseTokens, splitRef, textOf } from './utils.ts';
import type { Api, Model } from '@earendil-works/pi-ai';
import type { ModelRegistry } from '@earendil-works/pi-coding-agent';
import { PROVIDER_MAP } from './providers.ts';
import { matchSlug, matchSlugExact, matchSlugExactStrict, variantVeto } from './slug-matcher.ts';

// ── Constants ────────────────────────────────────────────────────────────

const SUB_DISCOUNT = 0.5; // Subscription discount factor

/**
 * Subscription cost rule (ADR-0025 B2). A subscription model's routing cost
 * is a sunk-cost stand-in: `SUBSCRIPTION_COST_EPSILON × listPrice ($/M)`.
 * ε is small enough that every subscription model undercuts any real
 * pay-per-token price, while the list price keeps the RELATIVE order among
 * subscription models (cheaper tier first — the quota-burn order the
 * quality window relies on).
 */
const SUBSCRIPTION_COST_EPSILON = 1e-6;
/**
 * Last-resort stand-in for a subscription model with no list price anywhere
 * (no registry price, no same-model OpenRouter entry): same magnitude as a
 * ~$1.5/M list price under the rule. A documented fallback, not model data.
 */
const SUBSCRIPTION_FALLBACK_COST = 1.5e-6;

// ── Model Map: authoritative model → GDPval slug mapping ──────────────────

type ModelMap = Record<string, string | null>;
let modelMap: ModelMap = {};
let modelMapWildcards: [string, string | null][] = []; // [prefix, slug]
let modelMapVersion = 0;
let gdpval: Record<string, number> = {};
let gdpvalVersion = 0;
let gdpvalIndex: Map<string, number> | null = null;
let lastIndexVersion = -1;

/**
 * Loads the model map from the YAML file
 */
export function loadModelMap(extDir: string): void {
  const yamlPath = path.join(extDir, 'model-map.yaml');
  try {
    const raw = YAML.parse(fs.readFileSync(yamlPath, 'utf-8')) as Record<string, string | null>;
    modelMap = {};
    modelMapWildcards = [];
    for (const [key, slug] of Object.entries(raw)) {
      if (key === null || typeof key !== 'string') continue;
      if (key.endsWith('*')) {
        modelMapWildcards.push([key.slice(0, -1), slug]);
      } else {
        modelMap[key] = slug;
      }
    }
    // Sort wildcards longest-first for most specific match
    modelMapWildcards.sort((a, b) => b[0].length - a[0].length);
    modelMapVersion++;
  } catch (err) {
    // CRITICAL: a parse error (e.g. duplicate YAML keys) leaves modelMap EMPTY,
    // so ALL model-map overrides silently stop working and every model falls
    // through to the lossy token-set + LLM fallback. Log loudly so this is
    // never silent again.
    errorLog(
      `[router] WARNING: model-map.yaml failed to parse (${err instanceof Error ? err.message : textOf(err)}); model-map overrides are DISABLED. Check for duplicate keys.`
    );
    modelMap = {};
    modelMapWildcards = [];
    modelMapVersion++;
  }
}

/**
 * Sets the GDPval scores
 */
export function setGdpval(scores: Record<string, number>): void {
  gdpval = { ...scores };
  gdpvalVersion++;
}

/** Read-only access to the current gdpval scores (for the LLM matcher prompt). */
export function getGdpval(): Record<string, number> {
  return gdpval;
}

/**
 * Sets the model map
 */
export function setModelMap(map: ModelMap, wildcards: [string, string | null][]): void {
  modelMap = map;
  modelMapWildcards = wildcards;
  modelMapVersion++;
}

/**
 * Strip provider prefix from ref: "chutes/deepseek-ai/DeepSeek-V3" → "deepseek-ai/DeepSeek-V3".
 * Only strips a KNOWN provider prefix — an unrecognized first segment is left
 * alone, since it might be part of the model id itself rather than a provider.
 * A provider is "known" if it is in:
 *   1. PROVIDER_MAP (the router's static provider definitions), OR
 *   2. cfg.providers (user config), OR
 *   3. piRegisteredProviders (pi's own modelRegistry — F11, 2026-09-02).
 * The third source is what makes pi-registered providers like 'pi-claude',
 * 'claude-bridge', and extension providers work: without it, stripProvider
 * would leave 'pi-claude/claude-sonnet-5' intact and GDPval/price inference
 * would never resolve the model id.
 * This is the only implementation; a second, unconditional-strip copy in
 * utils.ts was dead code (imported nowhere) and has been removed.
 */
export function stripProvider(ref: string): string {
  const i = ref.indexOf('/');
  if (i === -1) return ref;
  const prov = ref.slice(0, i);
  if (PROVIDER_MAP[prov] || cfg.providers?.[prov] || piRegisteredProviders.has(prov)) {
    return ref.slice(i + 1);
  }
  return ref;
}

/**
 * Look up GDPval slug for a model ref using model-map.yaml
 */
export function mapLookup(ref: string): string | null | undefined {
  const modelId = stripProvider(ref);
  // Exact match
  if (modelId in modelMap) return modelMap[modelId];
  // Wildcard match (longest prefix first)
  for (const [prefix, slug] of modelMapWildcards) {
    if (modelId.startsWith(prefix)) return slug;
  }
  return undefined; // not in map
}

// ── Model-id aliases (same underlying model, different id strings) ────────
//
// model-map.yaml routinely lists several raw ids under the same GDPval slug
// (e.g. `glm-5-2: glm-5-2` and `zai-glm-5-2: glm-5-2` — a provider's own API
// canonical id and its alias both point to one model). registryCost() needs
// this same grouping to retry a failed Pi-registry lookup under a sibling id:
// Mistral's /v1/models reports the canonical id "glm-5-2", but Pi's own
// model catalog (refreshed by `pi update --models`) indexes the identical
// model under "zai-glm-5-2" instead. Without an alias retry, registryCost
// silently returns null for "glm-5-2", and callers fall back to the scan's
// cost_per_m:0 placeholder (ADR-0006 "F3") — wrongly treating a real,
// priced model as free.
let modelMapAliasIndex: Map<string, string[]> | null = null;
let modelMapAliasIndexVersion = -1;

function buildModelMapAliasIndex(): void {
  const bySlug = new Map<string, string[]>();
  for (const [key, slug] of Object.entries(modelMap)) {
    // Only bare model ids (no "/") are usable as a registry lookup id —
    // provider-prefixed keys (e.g. "mistral/zai-glm-5-2") exist in
    // model-map.yaml purely to disambiguate GDPval slugs, not as ids a
    // provider's own registry would recognize.
    if (slug == null || key.includes('/')) continue;
    const group = bySlug.get(slug);
    if (group) group.push(key);
    else bySlug.set(slug, [key]);
  }
  modelMapAliasIndex = bySlug;
  modelMapAliasIndexVersion = modelMapVersion;
}

/**
 * Returns other model-map.yaml ids that share `modelId`'s GDPval slug (i.e.
 * known aliases for the same underlying model), excluding `modelId` itself.
 * Empty when `modelId` isn't in model-map.yaml or has no siblings.
 */
function aliasesFor(modelId: string): string[] {
  const slug = modelMap[modelId];
  if (slug == null) return [];
  if (modelMapAliasIndex === null || modelMapAliasIndexVersion !== modelMapVersion) {
    buildModelMapAliasIndex();
  }
  return (modelMapAliasIndex!.get(slug) ?? []).filter((k) => k !== modelId);
}

/**
 * Build GDPval index for fallback matching
 */
function buildGdpvalIndex(): void {
  gdpvalIndex = new Map();
  for (const [slug, score] of Object.entries(gdpval)) {
    const key = [...baseTokens(slug)].sort().join('|');
    const existing = gdpvalIndex.get(key);
    if (existing === undefined || score > existing) gdpvalIndex.set(key, score);
  }
  lastIndexVersion = gdpvalVersion;
}

/**
 * Lookup GDPval score for a model
 */
// ── LLM-assisted matches (3rd-tier fallback) ─────────────────────────────
// Populated by index.ts (populateLlmMatches) once per scan. Maps a model
// ref (e.g. "mistral-zai/zai-glm-5-2") to a gdpval slug that an LLM
// confidently matched. lookupGdp consults this AFTER the token-set fallback.
let llmModelMatches: Record<string, string> = {};

/** Set the LLM-derived model→slug matches (called from scan-runner.ts populateLlmMatches). */
export function setLlmMatches(matches: Record<string, string>): void {
  llmModelMatches = { ...matches };
}

/**
 * Resolve a model ref to its authoritative GDPval slug through the SAME
 * pipeline lookupGdp uses. Returns:
 *   string     — the matched slug (e.g. "mistral-medium-3-5")
 *   null       — explicitly excluded (mapLookup returned null, or matchSlug
 *                flagged it as a small/special model)
 *   undefined  — no match found at any stage
 *
 * This is the SINGLE source of truth for "which slug belongs to this ref".
 * Both lookupGdp (scoring) and getMatchedSlug (dedup) MUST go through here
 * so dedup and scoring can never disagree on model identity.
 *
 * Stage order (mirrors lookupGdp exactly):
 *   0. model-map.yaml explicit override (mapLookup)
 *   1. LLM-assisted match (in-memory + cached)
 *   2a. exact normalized score-key match (measured data keeps priority)
 *   2b. strict exact capability-only match (normalized + raw tuple + veto)
 *   2c. algorithmic slug-matcher (fuzzy token-set, then exclusion/null)
 *   3. capability-only fuzzy fallback (models AA has not benchmarked)
 */
// ── GDPval duplicate-spelling canonicalization (2026-09-20) ──────────

/**
 * Splits pure multi-digit version segments into single digits: 'glm-53' →
 * 'glm-5-3'. Used ONLY to detect GDPval scrape duplicates — never applied
 * to model refs. Segments containing letters ('31b', '4o', 'm1') and
 * single digits are untouched.
 */
function splatVersionRuns(slug: string): string {
  return slug
    .split('-')
    .map((seg) => (/^\d{2,}$/.test(seg) ? seg.split('').join('-') : seg))
    .join('-');
}

let slugCanonScores: Record<string, number> | null = null;
let slugCanon: Map<string, string> = new Map();

/**
 * Canonical map for GDPval duplicate spellings ('glm-53' → 'glm-5-3').
 *
 * The Artificial Analysis scrape lists the same model under two spellings
 * when the version contains a dot. The non-dashed key is a real
 * gdpval_scores entry and version-tuple parsing reads it as version [53],
 * which beats every real multi-part version ([5,3]: 53 > 5) in -latest
 * resolution — so 'zai-glm-latest' resolved to 'glm-53' while
 * 'zai-glm-5-3' resolved to 'glm-5-3': same model, DIFFERENT identity
 * keys, and same-slug dedup never fired (2026-09-20 /router panel showed
 * zai-glm-5, zai-glm-latest AND zai-glm-5-3 as three separate models).
 *
 * A key maps to its splatted twin ONLY when that twin EXISTS and carries
 * the SAME score — true duplicates collapse. Score-different twins stay
 * distinct: 'glm-52' (1232.78) is GDPval's non-reasoning variant, not a
 * duplicate of 'glm-5-2' (1357.35). Splatted keys without an existing
 * twin (dates like 'mistral-small-2603') are untouched.
 */
function getSlugCanon(scores: Record<string, number>): Map<string, string> {
  if (slugCanonScores !== scores) {
    const canon = new Map<string, string>();
    for (const key of Object.keys(scores)) {
      const twin = splatVersionRuns(key);
      if (twin !== key && twin in scores && scores[twin] === scores[key]) {
        canon.set(key, twin);
      }
    }
    slugCanon = canon;
    slugCanonScores = scores;
  }
  return slugCanon;
}

export function resolveSlug(ref: string): string | null | undefined {
  // SELF-HEALING, two independent checks:
  //
  // 1. gdpval completely empty (e.g. a fresh module load before any setCache
  //    call ran yet) → restore from cache.gdpval_scores.
  if (Object.keys(gdpval).length === 0 && cache.gdpval_scores) {
    Object.assign(gdpval, cache.gdpval_scores);
    gdpvalVersion++;
  }

  // 2. gdpval is non-empty but missing known gdpval_builtin entries. This
  //    happens after scan()'s AA scrape calls setGdpval(freshlyScrapedScores)
  //    — setGdpval REPLACES the entire gdpval map (`gdpval = {...scores}`),
  //    wiping whatever setConfig() had merged in earlier (gdpval_builtin is
  //    OUR OWN curated data, e.g. mistral-medium-3-5:933 — Artificial
  //    Analysis's scrape never contains these slugs, so a fresh scrape
  //    silently drops every model that only resolves through a builtin).
  //    Nothing re-applies gdpval_builtin before generateDynamicConfig runs,
  //    so the check-1 self-heal above doesn't fire (gdpval isn't EMPTY, just
  //    incomplete) — this caused a real scoring collapse (13/148 scored)
  //    caught by scan-sanity.ts on 2026-08-23. cfg.gdpval_builtin (set once
  //    by setConfig(), untouched by setGdpval()) is the reliable source to
  //    heal from — cache.gdpval_scores is NOT reliable here, since scan()
  //    writes the same wiped gdpval right back into cache.gdpval_scores
  //    immediately after the setGdpval() call.
  if (cfg.gdpval_builtin) {
    const missingBuiltin = Object.keys(cfg.gdpval_builtin).some((k) => !(k in gdpval));
    if (missingBuiltin) {
      Object.assign(gdpval, cfg.gdpval_builtin);
      gdpvalVersion++;
    }
  }

  // Stage 0: model-map.yaml explicit override (highest priority)
  // Explicit null means "exclude this model" — must be checked BEFORE the
  // algorithmic matcher, otherwise Turbo/Flash variants get matched to
  // their base model (e.g. GLM-5-Turbo → glm-5-2).
  const mapped = mapLookup(ref);
  if (mapped === null) return null; // explicitly excluded
  if (mapped !== undefined) return mapped; // explicit slug — authoritative

  // Canonicalization applies to every non-explicit stage below: all stages
  // must agree on ONE identity per model, or same-slug dedup splits.
  const scores = Object.keys(gdpval).length > 0 ? gdpval : (cache.gdpval_scores ?? {});
  const canon = getSlugCanon(scores);

  const capOnly = capabilityOnlyKeys(scores);
  // A guessed match never displaces a profile that names exactly this model
  // and can be estimated (it has a Briefcase value): stage 2b resolves it,
  // unless a measured score key matches exactly (2a). Without that value the
  // guess stays — it is then the only source of a GDPval score.
  const exactProfile = matchSlugExactStrict(ref, capOnly);
  const ownProfile =
    exactProfile !== undefined &&
    plainCapabilityOf(exactProfile, 'briefcase') !== null &&
    gdpEstimatorInfo() !== null;

  // Stage 1: LLM-assisted match (semantically understands versions)
  // The LLM can distinguish glm-5-2 from glm-5-3, and knows that
  // mistral-medium-2604 = mistral-medium-3-5 (date-versioned).
  // Variant veto (Sourcery PR #66 round): matches persisted BEFORE the
  // veto existed (in-memory or in cache.model_score_cache) may map a
  // variant ref to its parent slug (apodex-1.1-mini → apodex-1-1) — ignore
  // those and fall through to the algorithmic stages instead of letting
  // the stale match keep scoring the Mini as its parent.
  const llmMatch = llmModelMatches[ref];
  if (!ownProfile && llmMatch && !variantVeto(ref, llmMatch))
    return canon.get(llmMatch) ?? llmMatch;
  // Cached LLM matches (from cache.model_score_cache). Needed because esbuild
  // may bundle two instances of this module, and the routing.ts instance
  // doesn't share in-memory state with index.ts. A cached match may point at
  // a duplicate spelling — canonicalize like a fresh match.
  const cached = cache?.model_score_cache?.[ref];
  if (!ownProfile && cached && typeof cached === 'string' && !variantVeto(ref, cached))
    return canon.get(cached) ?? cached;

  // Stage 2a-2c: algorithmic slug-matcher (FALLBACK — only if LLM didn't match).
  // Duplicate-spelling keys are collapsed to their canonical twin BEFORE
  // matching, so version-tuple comparison never sees a [53] digit-run that
  // would beat every real multi-part version.
  const slugKeys = [...new Set(Object.keys(scores).map((k) => canon.get(k) ?? k))];

  // Stage 2a: exact score-key match — measured data must not be displaced
  // by an estimate, so this keeps priority over everything below.
  const exactScore = matchSlugExact(ref, slugKeys);
  if (exactScore !== undefined) return canon.get(exactScore) ?? exactScore;

  // Stage 2b: strict exact capability-only match — an unambiguous exact hit
  // on a multi-part-version capability-profile key (normalized form AND raw
  // number tuple, with variant veto and exclusion rules) wins over a FUZZY
  // score-key match. Without this, openrouter/z-ai/glm-5.4 fuzzily resolved
  // to measured score key glm-5-3 although capability_profiles carries the
  // exact key glm-5-4. Single-number and excluded refs stay on the old path.
  const exactCap = matchSlugExactStrict(ref, capOnly);
  if (exactCap !== undefined) return exactCap;

  // Stage 2c: fuzzy score-key match (rest of matchSlug: exclusion, fuzzy)
  const matched = matchSlug(ref, slugKeys);
  if (matched !== null && matched !== undefined) return canon.get(matched) ?? matched;
  // Stage 3: a model AA has not benchmarked on GDPval-AA has no key in the
  // score map, but the models page may carry its capability columns. Match the
  // ref against those keys with the same matcher, so the GDPval estimate and
  // the column lookups can find it. The decision stays the matcher's: a
  // `null` (excluded by the matcher) is returned as is.
  if (matched === null) return matched;
  return capOnly.length > 0 ? matchSlug(ref, capOnly) : matched;
}

let capOnlyCache: { profiles: unknown; scores: unknown; size: number; keys: string[] } | null =
  null;
/** Capability-profile slugs that have no GDPval key (cached per store identity). */
function capabilityOnlyKeys(scores: Record<string, number>): string[] {
  if (
    capOnlyCache?.profiles !== capabilityProfiles ||
    capOnlyCache.scores !== scores ||
    capOnlyCache.size !== Object.keys(scores).length
  ) {
    capOnlyCache = {
      profiles: capabilityProfiles,
      scores,
      size: Object.keys(scores).length,
      keys: Object.keys(capabilityProfiles).filter((k) => !Object.hasOwn(scores, k)),
    };
  }
  return capOnlyCache.keys;
}

/**
 * Returns the GDPval slug that was matched for a model ref, or null.
 * Used for deduplication: models that match the same slug are the same model
 * (e.g. mistral-medium-2604 and mistral-medium-latest both → mistral-medium-3-5).
 *
 * Thin wrapper over resolveSlug — dedup now uses the SAME pipeline as scoring,
 * so the two can never disagree on model identity.
 */
export function getMatchedSlug(ref: string): string | null {
  return resolveSlug(ref) ?? null;
}

export function lookupGdp(id: string): number | null {
  // Resolve the slug through the unified pipeline first.
  const slug = resolveSlug(id);
  if (!slug) return null; // explicitly excluded, or no match at any stage
  return plainGdpOf(slug) ?? estimatedGdpOf(slug, null);
}

/**
 * The MEASURED GDPval of a ref (AA's GDPval-AA row or a manual builtin), never
 * the Briefcase estimate. For callers that ask "does AA rate this model?".
 */
export function lookupGdpMeasured(id: string): number | null {
  const slug = resolveSlug(id);
  if (!slug) return null;
  return plainGdpOf(slug);
}

/** True when `lookupGdp(ref)` is the Briefcase estimate, not a measured value. */
export function isGdpEstimated(ref: string): boolean {
  const slug = resolveSlug(ref);
  if (!slug) return false;
  // The Ollama size heuristics are estimates too, whichever store holds them.
  if (cache.gdpval_estimated?.includes(slug)) return plainGdpOf(slug) !== null;
  return plainGdpOf(slug) === null && estimatedGdpOf(slug, null) !== null;
}

let gdpEstimator: {
  gdpvalVersion: number;
  profiles: unknown;
  excluded: unknown;
  fit: GdpEstimator | null;
} | null = null;

/** The fitted Briefcase -> GDPval line, or null when the data does not back one. */
export function gdpEstimatorInfo(): GdpEstimator | null {
  if (
    gdpEstimator?.gdpvalVersion !== gdpvalVersion ||
    gdpEstimator.profiles !== capabilityProfiles ||
    gdpEstimator.excluded !== cache.gdpval_estimated
  ) {
    // Ollama estimates (cache.gdpval_estimated) are not measurements.
    const estimated = new Set(cache.gdpval_estimated ?? []);
    const measured: Record<string, number> = {};
    for (const [slug, score] of Object.entries(gdpval)) {
      if (!estimated.has(slug)) measured[slug] = score;
    }
    gdpEstimator = {
      gdpvalVersion,
      profiles: capabilityProfiles,
      excluded: cache.gdpval_estimated,
      fit: fitGdpEstimator(measured, capabilityProfiles),
    };
  }
  return gdpEstimator.fit;
}

/** The estimate for a resolved slug at an effort level (null = plain Briefcase). */
function estimatedGdpOf(slug: string, level: EffortLevel | null): number | null {
  const fit = gdpEstimatorInfo();
  if (!fit) return null;
  const briefcase =
    level === null
      ? plainCapabilityOf(slug, 'briefcase')
      : (valueAtLevel(capabilityLevels, slug, level, (p) => p.briefcase) ??
        plainCapabilityOf(slug, 'briefcase'));
  return briefcase === null ? null : estimateGdp(fit, briefcase);
}

/** The plain GDPval value of an already resolved slug: direct key, else token-set synonym. */
function plainGdpOf(slug: string): number | null {
  if (lastIndexVersion !== gdpvalVersion) buildGdpvalIndex();

  // Direct slug → score (fast path)
  const direct = Object.hasOwn(gdpval, slug) ? gdpval[slug] : undefined;
  if (direct !== undefined) return direct;

  // Token-set fallback (slug may be a synonym whose score is stored under
  // a different key, e.g. mapped slug "mistral-medium-3-5" but score under
  // a token-equivalent key).
  const key = [...baseTokens(slug)].sort().join('|');
  return gdpvalIndex!.get(key) ?? null;
}

// ── Metrics Management ──────────────────────────────────────────────────

let metrics: Record<string, Metrics> = {};
let cfg: Config = { model_groups: {}, model_metrics: {}, providers: {} };
let cache: Cache = {};

/**
 * Returns the context window (in tokens) for a model ref, or null when
 * unknown. Registry-first, mirroring lookupPrice's Step 0 (PR #1 Sourcery
 * findings 1–4, 2026-09-20): models that live only in Pi's model registry —
 * including static free_models, which are deliberately never scanned — used
 * to get null from the scan-cache-only lookup and were unconditionally
 * dropped from every positive min_context_length group (bulk_reader /
 * code_writer) despite having a usable registered context window. The
 * registry is the source of truth for models Pi can actually stream; the
 * scan cache may never have seen them (or hold stale capabilities).
 *
 * Step 0: Pi's model registry (mandatory contextWindow field, like cost) —
 *        including the `:free`-suffix and model-map alias retries that
 *        findRegistryModel already handles.
 * Step 1: scan-cache `capabilities.contextWindow` — the field
 *        `src/capabilities.ts` normalizes from Mistral
 *        (`max_context_length`), OpenRouter (`context_length`), and Ollama
 *        (`model_info.*.context_length`) — for models that were scanned
 *        but are not (or no longer) in the registry.
 *
 * Null is authoritative for "unknown" — callers that need a floor (e.g. the
 * `min_context_length` group filter) must treat null as "fails the gate",
 * mirroring `lookupGdp`'s strict semantics, never as 0 or Infinity.
 */
export function lookupContextWindow(ref: string): number | null {
  // Step 0: Pi's model registry. Split only on the FIRST slash so
  // OpenRouter ids with slashes ("openrouter/z-ai/glm-5.2:free") resolve
  // correctly; findRegistryModel handles the `:free` suffix retry.
  const slashIdx = ref.indexOf('/');
  if (slashIdx > 0 && modelRegistry) {
    try {
      const registryModel = findRegistryModel(ref.slice(0, slashIdx), ref.slice(slashIdx + 1));
      const registryCw = registryModel?.contextWindow;
      if (typeof registryCw === 'number' && registryCw > 0) return registryCw;
    } catch {
      // Degraded registry (e.g. harness without a full mock) — fall through
      // to the scan cache instead of crashing the gate.
    }
  }

  // Step 1: scanned capabilities (fallback for models the registry doesn't
  // know — e.g. scanned-but-unregistered cache entries).
  const discovered = (cache.available_models ?? []).find((m) => `${m.provider}/${m.id}` === ref);
  const cw = discovered?.capabilities?.contextWindow;
  return typeof cw === 'number' ? cw : null;
}

/**
 * Provider IDs that pi's own modelRegistry has registered (e.g. 'pi-claude',
 * 'claude-bridge', 'ollama', 'lm-studio', plus anything an extension
 * registers). Populated by index.ts from
 * `sessionCtx.modelRegistry.getRegisteredProviderIds()` so the router
 * recognizes pi-registered providers it has no static PROVIDER_MAP entry for
 * (F11, 2026-09-02). Without this, stripProvider() leaves the full
 * 'pi-claude/claude-sonnet-5' ref intact because 'pi-claude' is neither in
 * PROVIDER_MAP nor cfg.providers — breaking GDPval/price inference for
 * every pi-registered provider.
 */
let piRegisteredProviders: Set<string> = new Set();

/**
 * Pi's own modelRegistry, set from the session_start handler (src/event-handlers.ts)
 * `ExtensionContext.modelRegistry` API. The registry is the authoritative
 * source for a model's real cost — `Model.cost` is a required field
 * populated from the provider itself (e.g. requesty's /v1/models reports
 * `input_price`/`output_price` per model). The router MUST query this
 * instead of reinventing price lookups through its own fallbacks
 * (cfg.model_metrics / openrouter_pricing / OR-backfill / cfg.providers),
 * which all silently miss providers Pi registered through other channels
 * (extensions, models.json, CLI flags) — the router cannot know which
 * source Pi used, only the registry is guaranteed to have the data.
 *
 * Typed as the host's own ModelRegistry facade (lint S5): the router calls
 * only the public `.find(provider, modelId)` / `.getAvailable()` methods.
 */
let modelRegistry: ModelRegistry | null = null;

/**
 * Reports the set of provider IDs pi's modelRegistry has registered, so
 * stripProvider() and other lookups can recognize pi-managed providers
 * (F11). Call this from index.ts after `session_start` once
 * `getRegisteredProviderIds()` is available, and again after any
 * `registerProvider` call that adds a new provider.
 */
export function setPiRegisteredProviders(ids: Iterable<string>): void {
  piRegisteredProviders = new Set(ids);
}

/** For tests: read back the registered-provider set. */
export function getPiRegisteredProviders(): Set<string> {
  return piRegisteredProviders;
}

/**
 * Publishes Pi's modelRegistry so `lookupPrice()`/`getM()` can read the real
 * `Model.cost` for any pi-registered provider (the authoritative source —
 * see the module-state comment above). Call from index.ts `session_start`
 * with `ctx.modelRegistry`, the same public API the router already uses for
 * `getAvailable()`/`find()` elsewhere. Pass `null` to clear (e.g. in tests).
 *
 * Clears the `metrics` cache: `getM()` snapshots `cost_per_m` on first call,
 * so a `getM()` that ran before the registry was published would otherwise
 * pin `'unknown'` forever even after the registry becomes available.
 */
export function setModelRegistry(registry: ModelRegistry | null): void {
  modelRegistry = registry;
  metrics = {};
}

/** For tests: read back the registry handle. */
export function getModelRegistry(): ModelRegistry | null {
  return modelRegistry;
}

/**
 * Sets the configuration
 */
export function setConfig(config: Config): void {
  cfg = config;
  if (config.gdpval_builtin) {
    // Additive merge (like the original closure): add builtins to EXISTING
    // gdpval scores, don't replace them. Builtins override scraped scores
    // for the same slug (manual correction takes precedence).
    Object.assign(gdpval, config.gdpval_builtin);
    gdpvalVersion++;
  }
}

/**
 * Sets the cache
 */
export function setCache(newCache: Cache): void {
  cache = newCache;
  // ADR-0023 round 2: capability profiles live in the cache and are read
  // through lookupCapability. REPLACE when the cache carries the field (the
  // scan passes the applied store — the latest scrape plus the rows retained
  // until they age out, src/score-store-diff.ts): a model or value the store dropped
  // must not linger in this mirror — the score-column gates read it, and a
  // stale value would admit, rank or keep a gate active on obsolete data
  // (Sourcery PR #80 round; same rule as gdpval_provenance below). A cache
  // without the field leaves the mirror untouched.
  if (cache.capability_profiles) {
    capabilityProfiles = { ...cache.capability_profiles };
    capabilityColumnsWithData = new Set(
      CAPABILITY_COLUMNS.filter((col) =>
        Object.values(capabilityProfiles).some((p) => typeof p?.[col] === 'number')
      )
    );
  }
  // Per-effort-level values (ADR-0039): REPLACE when the cache carries the
  // record, like the capability profiles above — a row the store dropped must
  // not linger. A cache without the record leaves the mirror untouched.
  if (cache.gdpval_levels) gdpvalLevels = { ...cache.gdpval_levels };
  if (cache.capability_levels) capabilityLevels = { ...cache.capability_levels };
  // Task-0 identity audit (2026-10-12): per-slug provenance. REPLACE when
  // the cache carries the field (scan passes the applied store —
  // rows it dropped must not linger as stale audit data; Sourcery PR #66
  // round), leave the mirror untouched when the field is absent.
  if (cache.gdpval_provenance) {
    gdpvalProvenance = { ...cache.gdpval_provenance };
  }
  if (cache.gdpval_scores) {
    // Additive merge: add scraped scores to EXISTING gdpval (which may have
    // builtins from setConfig). Builtins take precedence (manual overrides
    // win over scraped values).
    const merged: Record<string, number> = { ...cache.gdpval_scores };
    if (cfg.gdpval_builtin) {
      Object.assign(merged, cfg.gdpval_builtin);
    }
    Object.assign(gdpval, merged);
    gdpvalVersion++;
  }
}

/**
 * Sets the metrics
 */
export function setMetrics(newMetrics: Record<string, Metrics>): void {
  metrics = newMetrics;
}

// ── Capability Profiles (ADR-0023 round 2) ─────────────────────────────

// In-memory mirror of cache.capability_profiles — setCache merges into it
// (the same pattern as the `gdpval` map), so lookups work before the cache
// is written to disk and survive partial cache writes.
let capabilityProfiles: NonNullable<Cache['capability_profiles']> = {};

// In-memory mirrors of cache.gdpval_levels / cache.capability_levels (ADR-0039):
// the per-effort-level values, keyed `slug@level`. Only the level-aware lookups
// read them, so the key iterations of the plain stores never see an @level key.
let gdpvalLevels: Record<string, number> = {};
let capabilityLevels: NonNullable<Cache['capability_levels']> = {};

/**
 * Resolves a model ref to a capability column (AA-Briefcase Elo / coding
 * blend / reasoning blend) via the same slug pipeline as lookupGdp. Returns null when the
 * model, the profile, or the COLUMN is absent — null IS the fallback
 * signal (callers fall back to gdpval), never 0.
 */
export function lookupCapability(ref: string, column: CapabilityColumn): number | null {
  const slug = resolveSlug(ref);
  if (!slug) return null;
  return plainCapabilityOf(slug, column);
}

function plainCapabilityOf(slug: string, column: CapabilityColumn): number | null {
  const profile = capabilityProfiles[slug];
  if (!profile) return null;
  const v = profile[column];
  return typeof v === 'number' ? v : null;
}

/**
 * Whether ANY scanned model carries a value for `column`. The safety valve of
 * `Group.require_score_column`: with no data anywhere (scrape never ran,
 * failed or drifted) a "must have a value" gate would empty the group, so it
 * stands down instead.
 */
// Columns that have at least one value in the current profile mirror, computed
// once per setCache instead of scanning every profile per candidate per group
// (merge review 2026-11-01, Minor: hasCapabilityData was O(profiles) per call
// and the score-column gates call it per candidate).
let capabilityColumnsWithData: ReadonlySet<CapabilityColumn> = new Set();

export function hasCapabilityData(column: CapabilityColumn): boolean {
  return capabilityColumnsWithData.has(column);
}

/** Test/inspection accessor for the merged capability profiles. */
export function getCapabilityProfiles(): NonNullable<Cache['capability_profiles']> {
  return capabilityProfiles;
}

// ── GDPval Provenance (Task-0 identity audit 2026-10-12) ────────────────

// In-memory mirror of cache.gdpval_provenance, merged in setCache like
// capabilityProfiles. Read through lookupProvenance for identity audits.
let gdpvalProvenance: NonNullable<Cache['gdpval_provenance']> = {};

/**
 * Resolves a model ref to the scrape PROVENANCE (creator + raw displayName)
 * of the AA row behind its score, via the same slug pipeline as
 * lookupGdp. Returns null when the ref or the provenance is absent.
 * Never gates routing — this is audit/inspection data.
 */
export function lookupProvenance(ref: string): { creator?: string; displayName?: string } | null {
  const slug = resolveSlug(ref);
  if (!slug) return null;
  return gdpvalProvenance[slug] ?? null;
}

/** Test/inspection accessor for the merged gdpval provenance. */
export function getGdpvalProvenance(): NonNullable<Cache['gdpval_provenance']> {
  return gdpvalProvenance;
}

// ── Cost Resolution Helpers ────────────────────────────────────────────

/**
 * Resolves cost_per_m for a reference using the authoritative chain:
 * 1) registryCost (modelRegistry.find(provider,modelId).cost)
 * 2) subscription provider with no registry price → 0 placeholder
 * 3) isFreeModelRef: local provider, :free tag, free_models list, or
 *    cache-discovered cost_per_m: 0 → free, unless the registry prices the
 *    model (the 0 is a placeholder, ADR-0011 §1; a registry lookup that
 *    throws leaves it not free)
 * 4) otherwise 'unknown'
 *
 * This helper is used by both the config-default path and the early-return
 * healing path.
 */
function resolveCostPerM(ref: string): number | 'unknown' {
  const prov = ref.split('/')[0];
  const provDef = PROVIDER_MAP[prov];
  const provCfg = cfg.providers?.[prov];

  // 1. Registry is authoritative — try it first. The real registryCost()
  //    (not a naive find) handles pricingAlias and same-slug sibling ids
  //    (e.g. registry knows the model as 'zai-glm-5-2' while we ask for
  //    'glm-5-2'), and returns null for {0,0} registry costs so the free/
  //    local/subscription detection below applies.
  const { provider: rp, modelId: rm } = splitRef(ref);
  const regCost = registryCost(rp, rm);
  if (regCost) {
    // Use input price as the representative scalar (matches effCost's convention).
    return regCost.input;
  }

  // 2. Subscription providers with no registry price → 0 placeholder.
  // effCost's subscription rule (ADR-0025 B2) turns it into eps x list
  // price; billing counts from cfg.providers OR PROVIDER_MAP (an
  // anthropic/chutes model must get the rule cost, not 'unknown').
  if ((provCfg?.billing ?? provDef?.billing) === 'subscription') {
    return 0;
  }

  // 3. Free: local provider ($0 compute), :free tag, free_models list, or a
  //    scan-discovered cost_per_m of 0 — isFreeModelRef covers all four, so
  //    the former separate local-provider and discovered-0 steps were
  //    redundant copies of it (each masked every mutant on the other; nightly
  //    R1 mutation triage, 2026-10-07).
  if (isFreeModelRef(ref, cfg.providers, cache.available_models)) {
    return 0;
  }

  // 4. Unknown
  return 'unknown';
}

/**
 * Returns the metrics for a reference
 * Including benchmark data if available
 */
export function getM(ref: string): Metrics {
  if (metrics[ref]) {
    // gdpval is NOT cached — it can change as model-map / scraped scores
    // load. Always recompute it so the TUI reflects the current state.
    // Measured beats a configured value beats the Briefcase estimate (ADR-0041).
    metrics[ref].gdpval =
      lookupGdpMeasured(ref) ?? cfg.model_metrics?.[ref]?.gdpval ?? lookupGdp(ref) ?? 50;

    // Heal stale cost_per_m PLACEHOLDERS only: 'unknown' (written before the
    // registry was published, e.g. pi-claude) and 0 (scan placeholders for
    // custom providers) are re-resolved via the authoritative chain. A
    // resolved non-zero value is REAL (user-configured or registry-priced)
    // and must never be overwritten — otherwise an explicit cost_per_m
    // (e.g. model_metrics zai-glm-5-3: 1.4) would be clobbered back to the
    // chain's subscription-zero, defeating dedup-before-cost-gates
    // (regression: slug-canon-dedup "capped group" test).
    if (metrics[ref].cost_per_m === 0 || metrics[ref].cost_per_m === 'unknown') {
      metrics[ref].cost_per_m = resolveCostPerM(ref);
    }
    return metrics[ref];
  }

  const cm = cfg.model_metrics?.[ref] ?? {};

  // Start with user config; default to 0 (will be healed below)
  let costPerM: number | 'unknown' = cm.cost_per_m ?? 0;

  // If cost is 0 (default or explicit), resolve via authoritative chain.
  // This also handles explicit user 0: registry price wins over user 0
  // (matching the pre-existing config-default semantics — 0 is "unpriced",
  // not "forced free"; the :free tag / free_models list is the escape hatch).
  if (costPerM === 0) {
    costPerM = resolveCostPerM(ref);
  }

  return (metrics[ref] = {
    gdpval: lookupGdpMeasured(ref) ?? cm.gdpval ?? lookupGdp(ref) ?? 50,
    throughput_tps: cm.throughput_tps ?? 100,
    avg_latency_ms: cm.avg_latency_ms ?? 1000,
    cost_per_m: costPerM,
    last_updated: Date.now(),
  });
}

/**
 * Updates the metrics for a reference. The FIRST completed stream initializes
 * the EMA instead of blending into the placeholder defaults (1000 ms /
 * 100 tok/s) — with α = 0.3 one stream would leave latency 70 % placeholder.
 * A user-configured prior (model_metrics) is real information and still
 * blends. Throughput keeps its own counter (`tps_samples`): a stream can
 * complete without token counts, and such a stream is a latency sample but
 * never a throughput one. The inputs are turn-level: whole-turn duration and
 * input+output tokens, so one atypical first turn is the full estimate for
 * `fastest`/`cheapest` sorts until later streams blend in.
 */
export function updateMetrics(ref: string, latMs: number, tokens: number, durMs: number): void {
  const m = getM(ref),
    α = 0.3;
  const prior = cfg.model_metrics?.[ref];
  if ((m.samples ?? 0) === 0 && prior?.avg_latency_ms === undefined) {
    m.avg_latency_ms = latMs;
  } else {
    m.avg_latency_ms = m.avg_latency_ms * (1 - α) + latMs * α;
  }
  if (durMs > 0 && tokens > 0) {
    const tps = (tokens / durMs) * 1000;
    if ((m.tps_samples ?? 0) === 0 && prior?.throughput_tps === undefined) {
      m.throughput_tps = tps;
    } else {
      m.throughput_tps = m.throughput_tps * (1 - α) + tps * α;
    }
    m.tps_samples = (m.tps_samples ?? 0) + 1;
    cache.benchmarks ??= {};
    cache.benchmarks[ref] = m.throughput_tps;
  }
  m.samples = (m.samples ?? 0) + 1;
  m.last_updated = Date.now();
}

// ── Multi-Metric Scoring ────────────────────────────────────────────────

/**
 * Calculates a quality score for a model reference.
 * Uses GDPval (composite intelligence + throughput + cost-efficiency score from
 * artificialanalysis.ai) directly. Higher is better.
 *
 * Deliberately uncapped: scraped gdpval_scores in the scan cache now
 * routinely exceed 1000 (e.g. claude-sonnet-5=1603, glm-5-2=1497,
 * minimax-m3=1380) since artificialanalysis.ai rescaled its benchmark.
 * A Math.min(100, gdpval / 10) cap here used to be harmless when scores
 * topped out around 700-800, but once several elite models cross the
 * 1000 threshold they all saturate at the same capped score of 100 and
 * the 'best' sort degenerates to insertion order among them — observed
 * in production as openrouter/minimax-m2.7:free (gdpval 1157, capped to
 * 100) outranking pi-claude/claude-sonnet-5 (gdpval 1603, also capped to
 * 100) in the tactical group, so a stronger model's rate limit caused a
 * silent quality downgrade to a much weaker free model instead of falling
 * through to the next-best paid/subscription candidate.
 */
/**
 * The 'best' method's ranking score (ADR-0023 round 2). The second param
 * is the group's score_by column — it FINALLY does something: 'briefcase'
 * ranks by AA-Briefcase Elo (agentic knowledge work), 'coding' by the
 * SciCode/Terminal-Bench blend, 'reasoning' by the Intelligence Index /
 * Omniscience / HLE Diamond blend. Everything else (absent, 'gdpval', legacy
 * group-name strings from pre-round callers) ranks by the global GDPval —
 * the exact pre-round behavior.
 *
 * Group floors/caps (min_gdpval/max_gdpval) stay on GDPval regardless:
 * a column never changes which models are ADMITTED to a pool, only their
 * order within it (test pin: aa-capability-sourcing.test.ts "floors remain
 * GDPval-only").
 */
export function calculateScore(ref: string, column?: string, _config?: Config): number {
  if (isCapabilityColumn(column)) {
    const v = lookupCapability(ref, column);
    if (v !== null) return v;
  }
  return getM(ref).gdpval;
}

// ── Billing & Cost ────────────────────────────────────────────────────────

/**
 * PURE helper: is `ref` a free model? Takes explicit cfg/cache args so it
 * can be used both from module-state-bound code (billingTier) AND from
 * context-bound code (exclude.ts isExcluded) without coupling the latter to
 * global module state.
 *
 * A model is free iff:
 *   - its provider is local (ollama, lm-studio) — local compute is $0, OR
 *   - the ref carries an explicit `:free` tag, OR
 *   - it's listed in the provider's `free_models` config (any normalization), OR
 *   - it was discovered with cost_per_m === 0
 *
 * Note: local providers return true here too (they ARE free in the $0 sense),
 * even though billingTier classifies them as tier 2 (local), not tier 0.
 * Callers that need the tier should use billingTier(); callers that only need
 * the free/paid dichotomy (like exclude.ts paid_models_from) can use this.
 */
export function isFreeModelRef(
  ref: string,
  providers: Config['providers'],
  availableModels: Cache['available_models']
): boolean {
  const prov = ref.split('/')[0];
  const provDef = PROVIDER_MAP[prov];
  // Local providers are $0 — free in the cost sense.
  if (provDef?.local) return true;
  // Explicit :free tag in the ref (e.g. openrouter/.../gpt-4o-mini:free).
  // TERMINAL tag only (Sourcery PR #74): `includes` also matched refs like
  // vendor/x:free-v2, misclassifying a paid variant as free.
  if (ref.endsWith(':free')) return true;
  // Listed in the provider's free_models config (any normalization)
  const provCfg = providers?.[prov];
  if (provCfg?.free_models) {
    const freeList = provCfg.free_models;
    if (freeList.includes(ref)) return true;
    // The id after the provider prefix (a slashless ref is its own id, and
    // the check above already covered it).
    if (freeList.includes(ref.slice(ref.indexOf('/') + 1))) return true;
  }
  // Discovered with cost_per_m === 0 — but that 0 is a PLACEHOLDER, not a
  // price (ADR-0011 §1: "The system must not read 'not priced' as 'free'").
  // A registry price wins over it, exactly as resolveCostPerM already does;
  // only a registry that also says {0, 0} (or knows no price at all) leaves
  // the discovery free. Without this guard, the stale scan cache made every
  // paid Mistral model tier-0 "free" in tiered groups (2026-11-14: all 59
  // cache entries carried cost_per_m 0, incl. zai-glm-5-3 at $1.40/$4.40).
  const discovered = (availableModels ?? []).find((m) => `${m.provider}/${m.id}` === ref);
  if (discovered?.cost_per_m === 0) {
    const slash = ref.indexOf('/');
    // No registry (pre-session, or a pure-helper call): the placeholder stands,
    // as the single free-definition contract pins it. Only a registry that
    // ANSWERS with a price, or fails to answer at all, changes that.
    if (slash <= 0 || !modelRegistry) return true;
    let registryPrice: { input: number; output: number } | null;
    try {
      registryPrice = registryPriceStrict(ref.slice(0, slash), ref.slice(slash + 1));
    } catch {
      // The registry could not answer: the price is unknown, so the ref is
      // not called free on the placeholder's word (ADR-0011 §1).
      return false;
    }
    // null = the registry has no price, or {0,0}: the placeholder stands.
    return registryPrice === null;
  }
  return false;
}

/**
 * Returns the billing tier for a reference
 * 0=free, 1=subscription, 2=local, 3=payg
 *
 * SINGLE SOURCE OF TRUTH for "which billing tier does this model belong to".
 * fmtModel (display) and sortByBillingPreference (routing) MUST both go
 * through here so they can never disagree on whether a model is
 * free/subscription/local/payg.
 *
 * "Free" (tier 0) uses isFreeModelRef for the :free tag + free_models list +
 * discovered cost_per_m===0 checks (a registry price overrides the 0 placeholder) (but NOT the local-provider case, since
 * local is its own tier 2 — local models are $0 but classified as local, not
 * free, so they rank differently under sortByBillingPreference).
 */
export function billingTier(ref: string): number {
  const prov = ref.split('/')[0];
  const provDef = PROVIDER_MAP[prov];
  const billing = cfg.providers?.[prov]?.billing ?? provDef?.billing ?? 'pay_per_token';

  // Local providers (ollama, lm-studio) — their own tier, ahead of payg
  if (provDef?.local) return 2;
  // Subscription providers
  if (billing === 'subscription') return 1;
  // Free models: :free tag OR free_models config list OR discovered
  // cost_per_m === 0. isFreeModelRef also answers true for local providers,
  // which already returned tier 2 above.
  if (isFreeModelRef(ref, cfg.providers, cache.available_models)) return 0;
  return 3; // pay per token
}

/**
 * Whether `ref` is free for the paid_models_from rule (cost $0, including
 * local). Convenience over isFreeModelRef with module-state args — mirrors
 * exclude.ts isFreeModel. Use isFreeModelRef directly when you have a ctx.
 */
export function isFreeModel(ref: string): boolean {
  return isFreeModelRef(ref, cfg.providers, cache.available_models);
}

/**
 * Reads the real per-model cost from Pi's modelRegistry (the authoritative
 * source — `Model.cost` is a required field populated from the provider).
 * Returns `null` when the registry has no entry, or when both input and
 * output are 0 (the registry's value for a free/subscription model — we let
 * the caller's own free/local/subscription logic decide, so we don't
 * mis-classify a genuinely-free model as "unknown" here).
 *
 * Per Leitplanke: uses ONLY the public `modelRegistry.find(provider, modelId)`
 * API — no direct fs access to Pi's setup files, no standalone /v1/models
 * fetch for providers Pi already registered.
 */
/**
 * Tries `modelRegistry.find(provider, id)` for `modelId`, its `:free`-suffix-
 * stripped form, and every model-map.yaml sibling id — in that order. Shared
 * by registryCost()'s direct-provider attempt and its `pricingAlias` retry
 * (a provider that is the same upstream account under a different
 * router-internal key, e.g. mistral-zai → mistral), so both go through
 * identical id-matching logic.
 */
/**
 * Public streamability probe for the persist path (dynamic config
 * generation): whether `findRegistryModel` would resolve this ref at stream
 * time. Wraps the same id-matching logic (direct id, `:free`-stripped id,
 * model-map siblings) the router itself uses, so generated configs only
 * ever contain refs that can actually stream.
 */
export function hasRegistryModel(provider: string, modelId: string): boolean {
  return !!findRegistryModel(provider, modelId);
}

function findRegistryModel(provider: string, modelId: string): Model<Api> | undefined {
  // Not yet published (pre-session_start) / cleared in tests: nothing to
  // find. Mirrors registryCost's own guard; the old `any` form crashed with
  // a TypeError on this path instead.
  if (!modelRegistry) return undefined;
  let model = modelRegistry.find(provider, modelId);
  // Retry with the `:free` suffix stripped if the full-id lookup failed.
  // Pi's registry stores OpenRouter model ids WITHOUT the `:free` suffix
  // (OpenRouter exposes free/paid as separate endpoints, but Pi
  // normalizes to the base id). Without this retry, `find('openrouter',
  // 'z-ai/glm-5.2:free')` returns undefined → registryCost returns null →
  // getM sets cost_per_m='unknown' → effCost returns 'unknown' →
  // sortByMinCostIfAllPriced drops the model from the group (observed
  // 2026-09-10: z-ai/glm-5.2:free vanished from /router after the reload
  // while inkling-small:free stayed, because the latter was in the stale
  // cache.available_models and the former was not).
  if (!model && modelId.endsWith(':free')) {
    model = modelRegistry.find(provider, modelId.slice(0, -':free'.length));
  }
  // Retry under known model-map.yaml aliases (same underlying model,
  // different id string) — e.g. Mistral's API reports the canonical id
  // "glm-5-2", but Pi's own catalog indexes the identical model under its
  // alias "zai-glm-5-2". See aliasesFor()'s doc comment for the full
  // rationale (ADR-0006 "F3" placeholder-cost mixup this fixes).
  if (!model) {
    for (const alias of aliasesFor(modelId)) {
      model = modelRegistry.find(provider, alias);
      if (model) break;
    }
  }
  return model;
}

function registryCost(provider: string, modelId: string): { input: number; output: number } | null {
  if (!modelRegistry) return null;
  try {
    return registryPriceStrict(provider, modelId);
  } catch {
    return null;
  }
}

/**
 * The registry price for a ref, with the alias retry. Unlike registryCost this
 * THROWS when the registry lookup itself fails, so a caller can tell "the
 * registry says unpriced" (null) from "the registry could not answer" (throw).
 */
function registryPriceStrict(
  provider: string,
  modelId: string
): { input: number; output: number } | null {
  if (!modelRegistry) return null;
  let model = findRegistryModel(provider, modelId);
  // Retry under the provider's `pricingAlias` (same upstream account/API,
  // different router-internal provider key — e.g. mistral-zai → mistral).
  // Pi's own catalog only ever registers the primary key, so a
  // router-internal alias provider always misses on its own name.
  if (!model) {
    const aliasProvider = PROVIDER_MAP[provider]?.pricingAlias;
    if (aliasProvider) model = findRegistryModel(aliasProvider, modelId);
  }
  if (!model?.cost) return null;
  const { input, output } = model.cost;
  if (typeof input !== 'number' || typeof output !== 'number') return null;
  // A model with both prices 0 is registered as free — return null so the
  // caller's free/local/subscription detection applies (e.g. ollama, or a
  // subscription provider with sunk cost). Returning {0,0} here would be
  // ambiguous with "unknown" in downstream `effCost` logic.
  if (input === 0 && output === 0) return null;
  return { input, output };
}

/**
 * Looks up the price for a reference
 * Returns null if not found, or { input: 'unknown', output: 'unknown' } if model exists but price is unknown
 */
export function lookupPrice(
  ref: string
): { input: number | 'unknown'; output: number | 'unknown' } | null {
  // 0. Pi's modelRegistry is the authoritative source — ask it FIRST.
  //    `Model.cost` is populated from the provider's own /v1/models (e.g.
  //    requesty reports `input_price`/`output_price` per model). The router's
  //    own fallbacks below were built before the registry was available and
  //    silently miss any provider Pi registered through other channels
  //    (extensions, models.json, CLI flags) — they all went to 'unknown',
  //    causing `min_cost_if_all_priced` groups to fall back to `best gdpval`
  //    and pick the strongest (most expensive) model in a "trivial" group.
  const { provider: p0, modelId: m0 } = splitRef(ref);
  let regCost: { input: number; output: number } | null = null;
  let registryFailed = false;
  try {
    regCost = registryPriceStrict(p0, m0);
  } catch {
    registryFailed = true;
  }
  if (regCost) return regCost;

  // 1. Check config metrics first
  const cm = cfg.model_metrics[ref];
  if (cm?.cost_per_m !== undefined) {
    const cost = cm.cost_per_m;
    if (cost === 'unknown') {
      return { input: 'unknown', output: 'unknown' };
    }
    return { input: cost, output: cost };
  }

  return fallbackWithoutRegistry(ref, registryFailed);
}

/**
 * The OpenRouter/config fallback for a price read whose registry lookup did not
 * answer. A scanned zero that the registry could not confirm is a placeholder,
 * not a price, so it comes back unknown (ADR-0011 §1). Config zeros and the
 * provider-level sunk-cost estimate are explicit evidence and pass through.
 */
function fallbackWithoutRegistry(
  ref: string,
  registryFailed: boolean
): { input: number | 'unknown'; output: number | 'unknown' } | null {
  const fallback = orFallbackPrice(ref);
  if (!registryFailed || fallback?.input !== 0 || fallback.output !== 0) return fallback;
  const discovered = (cache.available_models ?? []).find((m) => `${m.provider}/${m.id}` === ref);
  if (discovered?.cost_per_m !== 0 || isFreeByDefinition(ref)) return fallback;
  // An owner-configured provider price is explicit evidence, even when the
  // same ref also has a scanned placeholder 0.
  if (cfg.providers?.[ref.split('/')[0]]?.cost_per_m !== undefined) return fallback;
  return { input: 'unknown', output: 'unknown' };
}

/** Free by the ref's own definition: the :free tag, a local provider, or the free_models list. */
function isFreeByDefinition(ref: string): boolean {
  const prov = ref.split('/')[0];
  if (PROVIDER_MAP[prov]?.local || ref.endsWith(':free')) return true;
  const freeList = cfg.providers?.[prov]?.free_models ?? [];
  return freeList.includes(ref) || freeList.includes(ref.slice(ref.indexOf('/') + 1));
}

/**
 * The OpenRouter-backed fallback chain shared by lookupPrice and
 * lookupListPrice: exact pricing-cache ref, same-model backfill from other
 * providers, then the provider-level cost estimate.
 */
// Normalized-id index of the PAID entries in openrouter_pricing (M3).
// A generation is keyed by object identity + key count: scan-runner
// mutates the pricing object in place (adds/overwrites keys) without
// calling setCache, so identity alone would go stale; the key count
// catches additions. A same-count price OVERWRITE is not detected until
// the next generation change — acceptable for this stand-in cost (the
// table is fully rewritten by every scan; new ids change the count).
let orNormIndex: Map<string, { input: number; output: number }> | null = null;
let orNormIndexPricing: Cache['openrouter_pricing'] | undefined | null = null;
let orNormIndexKeys = -1;

function orPaidNormIndex(): Map<string, { input: number; output: number }> {
  const pricing = cache.openrouter_pricing;
  const keys = pricing ? Object.keys(pricing).length : 0;
  if (pricing !== orNormIndexPricing || keys !== orNormIndexKeys) {
    const idx = new Map<string, { input: number; output: number }>();
    if (pricing) {
      for (const [k, v] of Object.entries(pricing)) {
        if (v.input <= 0) continue; // skip free-tier
        const n = norm(k); // norm() itself keeps only the last path segment
        if (!idx.has(n)) idx.set(n, v); // first entry wins, like the loop
      }
    }
    orNormIndex = idx;
    orNormIndexPricing = pricing;
    orNormIndexKeys = keys;
  }
  return orNormIndex!;
}

function orFallbackPrice(
  ref: string
): { input: number | 'unknown'; output: number | 'unknown' } | null {
  // 2. Check pricing cache by exact provider/model ref
  if (cache.openrouter_pricing?.[ref]) {
    const price = cache.openrouter_pricing[ref];
    // If price exists but is 0, check if it's explicitly free or unknown
    if (price.input === 0 && price.output === 0) {
      // Check if this is a known free model
      const discovered = (cache.available_models ?? []).find(
        (m) => `${m.provider}/${m.id}` === ref
      );
      const prov = ref.split('/')[0];
      const freeModels = cfg.providers?.[prov]?.free_models ?? [];

      if (discovered?.cost_per_m === 0 || freeModels.includes(ref)) {
        return { input: 0, output: 0 };
      }
      // Otherwise, it's unknown
      return { input: 'unknown', output: 'unknown' };
    }
    return price;
  }

  // 3. Backfill: find paid OpenRouter pricing for same model. The paid
  // entries are indexed by normalized model id (review M3, 2026-10-07):
  // this runs inside sort comparators via effCost, and a linear norm()
  // scan over the whole pricing table per call made group sorts O(n^2) in
  // the table size. The index keeps first-entry-wins order, matching the
  // loop it replaces.
  const { provider, modelId } = splitRef(ref);
  const hit = orPaidNormIndex().get(norm(modelId));
  if (hit) return hit;

  // 4. Fallback: use provider-based cost estimate if available
  if (cfg.providers?.[provider]?.cost_per_m !== undefined) {
    const cost = cfg.providers[provider].cost_per_m;
    return { input: cost, output: cost };
  }

  return null;
}

/**
 * PAYG list price ("what would this cost on pay-as-you-go") — the same
 * philosophy as the /router cost report's Marginal column, and the price
 * SOURCE of the ADR-0025 B2 subscription rule: effCost prices a subscription
 * model without a usable registry price at eps x this list price, so the
 * "sentinel models are gone" problem is solved by derivation. Unlike
 * lookupPrice this SKIPS model_metrics: a user-layer cost_per_m wins for
 * routing (and max_cost gating, ADR-0010) but must not hide the real list
 * price from the display (2026-10-04 regression: opus-5-5 showed "$0.0/$0.0"
 * while sonnet-5-5 showed its real $2/$10 via the OR backfill).
 */
export function lookupListPrice(
  ref: string
): { input: number | 'unknown'; output: number | 'unknown' } | null {
  const { provider, modelId } = splitRef(ref);
  let regCost: { input: number; output: number } | null = null;
  let registryFailed = false;
  try {
    regCost = registryPriceStrict(provider, modelId);
  } catch {
    registryFailed = true;
  }
  if (regCost) return regCost;
  return fallbackWithoutRegistry(ref, registryFailed);
}

/**
 * Diagnostic helper for the /router scan: which of the given refs have
 * 'unknown' effCost? These are the models that can no longer flip a
 * min_cost_if_all_priced group (2026-09-26 fix), but an unpriced model is
 * still a data gap worth surfacing — the scan logs them so the operator
 * can add pricing (config, model-map, or registry) or exclude them.
 */
export function collectUnknownCostRefs(refs: string[]): string[] {
  return refs.filter((r) => effCost(r) === 'unknown');
}

/**
 * The subscription cost rule (ADR-0025 B2): for a subscription-billed,
 * non-local provider, `ε × listPrice` from the registry/OpenRouter backfill
 * chain (lookupListPrice), or the constant fallback when no list price
 * exists. Returns null for every other provider (the caller keeps its
 * existing zero/free handling). Evaluated per call, never cached in getM:
 * the OpenRouter pricing cache can arrive after the first cost lookup.
 */
function subscriptionRuleCost(ref: string): number | null {
  const prov = ref.split('/')[0];
  if (PROVIDER_MAP[prov]?.local) return null;
  if ((cfg.providers?.[prov]?.billing ?? PROVIDER_MAP[prov]?.billing) !== 'subscription')
    return null;
  const list = lookupListPrice(ref);
  if (list && typeof list.input === 'number' && list.input > 0)
    return SUBSCRIPTION_COST_EPSILON * list.input;
  return SUBSCRIPTION_FALLBACK_COST;
}

/**
 * Calculates the effective cost for a reference
 * Returns 'unknown' if cost cannot be determined
 */
export function effCost(ref: string): number | 'unknown' {
  const m = getM(ref),
    prov = ref.split('/')[0];

  // 1. Use metrics cost_per_m if set to a non-zero value.
  //    cost_per_m: 0 is a valid value (free model) and must NOT be treated
  //    as "unpriced" and replaced by a positive default — that would cause
  //    max_cost: 0 groups to exclude free models!
  //    Exception: an unpriced subscription model (registry cost {0,0} → 0)
  //    is not free — it takes the subscription rule's stand-in cost.
  let base: number | 'unknown' = m.cost_per_m;
  if (base === 0) {
    const sub = subscriptionRuleCost(ref);
    // The rule cost IS the effective subscription price (eps x list). It must
    // NOT fall through to the SUB_DISCOUNT below: that would halve it a
    // second time, and only for providers whose billing comes from
    // cfg.providers — a 2x skew between cfg-declared and PROVIDER_MAP-only
    // subscription providers (review M2, 2026-10-07).
    if (sub === null) return 0; // explicitly free
    return sub * costMux(prov);
  }

  // getM() heals every ref's cost_per_m to a defined value (number, or the
  // 'unknown' sentinel via resolveCostPerM), so `base` is never undefined
  // here. The former price-lookup / provider-estimate / default-cost
  // fallback steps were unreachable and are removed (nightly R1 mutation
  // triage, 2026-10-07; pinned by test/no-coverage-sweep.test.ts).
  // At this point, base is a number or the 'unknown' sentinel.
  if (typeof base !== 'number') {
    return 'unknown';
  }

  // Apply subscription discount
  if (cfg.providers?.[prov]?.billing === 'subscription') {
    base *= SUB_DISCOUNT;
  }

  return base * costMux(prov);
}

/**
 * Returns the cost multiplier for a provider
 */
export function costMux(prov: string): number {
  return cache.cost_mux?.[prov] ?? 1;
}

// ── Usage Stats ──────────────────────────────────────────────────────────

/**
 * Returns the token usage for a reference over the last days
 */
export function getUsage(ref: string, days: number): number {
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  return (cache.usage_log ?? [])
    .filter((e) => e.ref === ref && e.ts > cutoff)
    .reduce((sum, e) => sum + e.tokens, 0);
}

/**
 * Returns the token usage for all references over the last days
 */
export function getUsageAll(days: number): Record<string, number> {
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  const result: Record<string, number> = {};
  for (const e of cache.usage_log ?? []) {
    if (e.ts > cutoff) result[e.ref] = (result[e.ref] ?? 0) + e.tokens;
  }
  return result;
}

/**
 * Provider cache tokens per reference over the last days (Phase 5a). Entries
 * written before 5a carry no cache fields and contribute 0, so the share is a
 * lower bound for windows that straddle the upgrade.
 */
export function getCacheUsageAll(
  days: number
): Record<string, { cacheRead: number; cacheWrite: number }> {
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  const result: Record<string, { cacheRead: number; cacheWrite: number }> = {};
  for (const e of cache.usage_log ?? []) {
    if (e.ts <= cutoff || (!e.cacheRead && !e.cacheWrite)) continue;
    const r = (result[e.ref] ??= { cacheRead: 0, cacheWrite: 0 });
    r.cacheRead += e.cacheRead ?? 0;
    r.cacheWrite += e.cacheWrite ?? 0;
  }
  return result;
}

/**
 * GDPval at an effort level (ADR-0038, ADR-0039): the value of `level` from
 * the level store, the nearest lower measured level when AA has no row for it,
 * and the plain `lookupGdp` value for a family without level entries, for an
 * unknown level (`null`), and for a slug the user pinned in `gdpval_builtin`
 * (a manual override is authoritative; plan decision 1 of the builtin-scores
 * plan flips that to "AA wins" when it lands — flip this guard with it).
 *
 * Limit: the level store is read under the RESOLVED slug only. A model whose
 * plain score the token-set fallback finds under a synonym key keeps that
 * plain (highest-variant) value; AA's own slugs are already canonical.
 *
 * A model the model map excludes (`null`) stays null at every level.
 */
export function lookupGdpAt(ref: string, level: EffortLevel | null): number | null {
  const slug = resolveSlug(ref);
  if (!slug) return null;
  const plain = plainGdpOf(slug);
  if (level === null) return plain ?? estimatedGdpOf(slug, null);
  if (cfg.gdpval_builtin && Object.hasOwn(cfg.gdpval_builtin, slug)) return plain;
  return (
    valueAtLevel(gdpvalLevels, slug, level, (v: number) => v) ??
    plain ??
    estimatedGdpOf(slug, level)
  );
}

/**
 * A capability column at an effort level (ADR-0038, ADR-0039). Each column
 * resolves on its own: the nearest lower measured level among the entries that
 * carry THIS column, the plain `lookupCapability` value when none does. Same
 * resolved-slug limit as lookupGdpAt.
 */
export function lookupCapabilityAt(
  ref: string,
  column: CapabilityColumn,
  level: EffortLevel | null
): number | null {
  const slug = resolveSlug(ref);
  if (!slug) return null;
  const plain = plainCapabilityOf(slug, column);
  if (level === null) return plain;
  return valueAtLevel(capabilityLevels, slug, level, (p) => p[column]) ?? plain;
}
