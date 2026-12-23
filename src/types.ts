// src/types.ts
// TypeScript type definitions for the pi-model-router

import type { IntegrationConfig } from './integration.ts';
import type { CapabilityColumnFill } from './capability-drift.ts';
import type { LastSeen, ScoreStoreName, ScrapeSummary } from './score-store-diff.ts';

// ── Core Types ────────────────────────────────────────────────────────────

/**
 * The Artificial Analysis capability columns a group can rank by
 * (`Group.score_by`), next to the global GDPval. ONE list so every place that
 * asks "is this a capability column?" agrees when a column is added.
 */
export const CAPABILITY_COLUMNS = ['briefcase', 'coding', 'reasoning'] as const;
export type CapabilityColumn = (typeof CAPABILITY_COLUMNS)[number];

export function isCapabilityColumn(value: unknown): value is CapabilityColumn {
  return typeof value === 'string' && (CAPABILITY_COLUMNS as readonly string[]).includes(value);
}

/**
 * A leaderboard row as read, kept when its slug is not authoritative
 * (cache.gdpval_unjoined): `via` says how far the join got — "derived" (a
 * slug made from the name, `slug` set) or "none" (no slug could be made).
 */
export interface UnjoinedGdpvalRow {
  displayName: string;
  creator?: string | undefined;
  elo: number;
  confidenceInterval?: string | undefined;
  releaseDate?: string | undefined;
  via: 'derived' | 'none';
  slug?: string | undefined;
}

export interface Defaults {
  gdpval_url: string;
  leaderboard_models_url: string;
  backoff_minutes: number[];
  soft_backoff_ms: number[];
  cost_mux_at_hit: number;
  sub_discount: number;
  models_ttl_ms: number;
  max_stream_retries: number;
  empty_response_timeout_ms: number;
  reasoning_empty_response_timeout_ms: number;
  stall_timeout_ms: number;
  rate_limit_wait_max_ms: number;
  ollama_max_concurrent_streams: number;
  strip_suffixes: string[];
}

export interface Metrics {
  gdpval: number;
  throughput_tps: number;
  avg_latency_ms: number;
  cost_per_m: number | 'unknown';
  last_updated: number;
  /** Completed streams folded into the latency EMA in this process; 0 or undefined = latency is a placeholder. */
  samples?: number;
  /** Completed streams with token counts folded into the throughput EMA; 0 or undefined = throughput is a placeholder. Kept separate from `samples`: a stream can complete without token counts. */
  tps_samples?: number;
}

export interface RateLimit {
  cooldown_until: number;
  backoff_ms: number;
  hits: number;
  /** Optional reset-at timestamp (Unix ms). When present, the cooldown_until
   * is at least this value — set from a parsed rate-limit reset time so the
   * router doesn't retry before the provider's window actually resets. */
  resetAtMs?: number;
}

interface PipeStep {
  method: string;
  top_k?: number;
}

export interface Group {
  description?: string;
  method: string;
  top_k?: number;
  pipeline?: PipeStep[];
  models?: string[];
  /**
   * Quality floor as a percentage of the best GDPval in the group's eligible
   * pool (ADR-0040). Independent of `min_gdpval`: both apply when both are
   * set. Stands down below 3 scored refs or with a non-positive best value.
   */
  min_gdpval_pct?: number;
  min_gdpval?: number;
  /** Upper tier boundary as a percentage of the pool's best GDPval (ADR-0040); the relative form of `max_gdpval`. */
  max_gdpval_pct?: number;
  /** Floor on the `score_by` column as a percentage of the pool's best value in it (ADR-0040); the relative form of `min_score`. */
  min_score_pct?: number;

  /**
   * Maximum GDPval a group member may have — the hard upper tier boundary,
   * symmetric to `min_gdpval` (owner decision 2026-10-04, ADR-0023). Keeps
   * top-tier models out of a group they would otherwise dominate via the
   * `best` method's score convergence: e.g. `code_complex` capped at 1700
   * admits glm-5-3 (1644) but excludes claude-opus-5-5 (1900) and
   * claude-sonnet-5-5 (1844), reserving those for `planning`. Strict
   * null-fails semantics, matching `min_gdpval`: a model with a null
   * (unscored) GDPval fails a positive cap. Absent/0 = no upper bound.
   */
  max_gdpval?: number;

  /**
   * Which capability column ranks WITHIN this group (ADR-0023 round 2):
   * 'gdpval' (default) | 'briefcase' (AA-Briefcase Elo — agentic knowledge
   * work, the natural design score) | 'coding' (SciCode/Terminal-Bench
   * blend) | 'reasoning' (equal thirds of AA Intelligence Index, Omniscience
   * and HLE Diamond — the planning score, owner decision 2026-10-31).
   * Floors and caps stay on the global GDPval — a column never changes
   * which models are ADMITTED, only their order within the pool (the opt-in
   * exceptions are `require_score_column` and `min_score`).
   * A model WITHOUT a value for the column is never mixed into the column
   * ranking by its GDPval: it ranks after every model that has the column,
   * in GDPval order among themselves (owner decision 2026-10-26).
   * calculateScore itself keeps the gdpval fallback for its callers.
   */
  score_by?: 'gdpval' | CapabilityColumn;
  /**
   * Refuse models that have no value in this group's `score_by` capability
   * column ("a model that cannot be measured on this does not belong in this
   * category", owner decision 2026-10-31). Default off: such models only rank
   * last. Safety valve: when NO model has a value for the column (scrape never
   * ran or failed) the gate stands down, so a stale install does not end up
   * with an empty group. No effect on `gdpval` groups.
   */
  require_score_column?: boolean;
  /**
   * Minimum value in this group's own `score_by` capability column (>=, a
   * model WITHOUT a value fails, like `min_gdpval`). GDPval floors admit on
   * one benchmark; this is the floor on the column the group actually ranks
   * by — GDPval alone let a fast "Flash" model into planning (GDPval 1746)
   * whose reasoning blend ranks it near last (owner decision 2026-10-31).
   * Absent/0 = no floor. Stands down together with `require_score_column`
   * while no model has a value for the column, and does nothing for groups
   * without a capability column.
   */
  min_score?: number;
  max_cost?: number;
  max_cost_per_m?: number;

  /**
   * Minimum model context window (in tokens) required for this group.
   * Models whose scanned `capabilities.contextWindow` is unknown or below
   * this value are dropped — matching the strict (null-fails) semantics of
   * `min_gdpval`. Use this for use-case groups that must hold large inputs
   * (e.g. `bulk_reader` reading several files at once). Absent/0 = no
   * context-length gate (default; preserves existing behaviour).
   */
  min_context_length?: number;
  exclude_providers?: string[];
  /**
   * Model refs to drop from this group. Each entry is an exact ref, or a glob
   * where `*` matches any run of characters (same matcher as `exclude.models`).
   * Use a glob for a whole tier, e.g. `"*:free"`.
   */
  exclude_models?: string[];
  /**
   * Per-group cache-aware compaction settings (Phase 5b): each field wins
   * over the same field of the global `context_budget`; absent fields fall
   * back to the global values. Absent everywhere = feature off.
   * See src/context-compaction.ts.
   */
  context_budget?: ContextBudgetConfig;
  /**
   * Billing-tier ranking override, applied as a post-sort pass by
   * `resolveGroup()` (live selection) and `getTopModels()` (display) AFTER
   * the group's `method` has ordered the candidates. It re-ranks by billing
   * tier only; it does not change which models passed the filters.
   *
   * Orderings (see `Router.sortByBillingPreference`):
   * - 'default':      free → subscription → local → payg
   * - 'local_first':  free → local → subscription → payg
   * - 'strict_local': local → free → subscription → payg — for cheap groups
   *   (simple) where the local daemon should answer first: best
   *   latency and no quota burn, ahead of even the $0 remote models.
   *
   * Note that a subscription model's nominal $0 cost does NOT mean it is
   * free — those plans hide a hard time/token limit (the pi-claude
   * incident, 2026-09-26). Prefer the local daemon or a genuine `:free`
   * model over a subscription model for cheap work.
   */
  billing_preference?:
    | 'default'
    | 'local_first'
    | 'strict_local'
    | 'cloud_first'
    | 'local_before_payg';
  /** Groups to try (in order) when all candidates in this group fail. e.g. ["planning", "standard"] */
  fallback_groups?: string[];
}

export interface ProviderKey {
  key: string;
  label?: string;
}

export interface ProviderConfig {
  billing: string;
  monthly_cost_usd?: number;
  /**
   * Budget pacing (task-type-balancing Phase 4): a spend allowance the
   * router compares its own usage_log counter against. A provider that runs
   * ahead of the LINEAR target for the current window is DEMOTED (ranked
   * behind on-pace candidates, never excluded). Works for capped
   * subscriptions and pay-per-token spend limits alike; absent = off (the
   * shipped default — user-layer key). See src/budget-pacing.ts.
   */
  budget?: ProviderBudget;
  /**
   * Legacy (ADR-0022): key entries are no longer read, resolved, or written
   * by the router — pi resolves credentials. The field stays so old
   * router-config files with leftover `keys` arrays still parse.
   */
  keys?: ProviderKey[];
  free_models?: string[];
  cost_per_m?: number; // Cost per million tokens (for subscription providers)
}

/** User-tunable knobs of the provider circuit breaker (Config.provider_breaker, plan D8). */
export interface BreakerConfig {
  /** Kill switch for the CLOUD breaker; local (ADR-0016) always stays active. Default true. */
  enabled?: boolean;
  /** Distinct models with evidence needed to trip, per provider class. Defaults: cloud 3, local 2. */
  min_models?: { cloud?: number; local?: number };
  /** Evidence window in seconds. Default 600. */
  window_s?: number;
  /** Cooldown ladder per repeated trip, in seconds. Default [120, 300, 900]. */
  cooldown_s?: number[];
}

/** The `classifier` config block (plan 2026-11-14-config-surface-and-ui.md). */
export interface ClassifierConfig {
  /** Local chain: the Ollama classifier models. Unset pins are derived by the scan probe. */
  local?: {
    /** Pinned primary, an Ollama ref such as "ollama/<model>:<tag>". No shipped value (ADR-0025). */
    model?: string;
    /** Pinned second local model. */
    fallback?: string;
  };
  /** Cloud chain: runs after the local chain gave no answer (ADR-0032). */
  cloud?: {
    /** Use cloud models for classification. Off in code (data minimization); shipped on. */
    enabled?: boolean;
    /** Pinned cloud classifier ("provider/id"), tried first. */
    model?: string;
    /** Ordered candidates ("provider/id"); replaces the automatic chain. Each must resolve in pi's registry. */
    candidates?: string[];
    /** Opt-in (ADR-0033): a local reply below MIN_CONFIDENCE is escalated to the cloud chain once. */
    escalate_low_confidence?: boolean;
  };
  /** Decision log (privacy and retention). */
  log?: ClassifierLogConfig;
}

export interface ClassifierLogConfig {
  enabled?: boolean;
  store_text?: 'none' | 'snippet' | 'full';
  /** Rotation size of the decision log file (default 20 MiB). */
  max_bytes?: number;
  /** Files kept including the live one (default 3). */
  keep?: number;
}

/** The `integrations` block: one optional key per component. */
export interface IntegrationsConfig {
  /**
   * Opt-in local Laya typed-decision classifier stage (Apache 2.0; spike at
   * docs/research/2026-10-09-laya-spike.md, plan at
   * docs/plans/2026-10-09-laya-tasks1-5.md). Disabled by default; requires a
   * `checkpoint` when enabled — the router never downloads weights.
   */
  laya?: ClassifierLayaConfig;
}

export interface ClassifierLayaConfig extends IntegrationConfig {
  /** Enable the local Laya classifier stage. Default false — active use is gated
   * behind the golden-set benchmark (AGENTS.md §1 / Task 8). */
  enabled?: boolean;
  /** Minimum Laya confidence for a result to decide (default 0 = no gate, ADR-0036).
   * The confidence scale is uncalibrated (ECE 0.466), so a gate is not a
   * measured quality bar; a user who wants one sets a value between 0 and 1. */
  confidence_threshold?: number;
  /** Endpoint of the local Laya wrapper/sidecar (default http://127.0.0.1:8089).
   * The wrapper speaks POST /classify {prompt, context?} ->
   * {category, confidence, probabilities, ms}, and optionally GET /health ->
   * {status, model?, version?, backend?, artifact_sha256?, head_sha256?}. */
  endpoint?: string;
  /** The model the user expects the sidecar to serve: `<model>@<version>` for a
   * `pi-laya-model` install (e.g. router@1.0.0), or an HF repo path with a revision.
   * REQUIRED when enabled. It is the decision-log label only when the sidecar
   * does not report its identity on GET /health; a reported `<model>@<version>`
   * wins, and /router status warns when a configured `<model>@<version>`
   * disagrees with it. The router never downloads weights — installing is an
   * explicit `pi-laya-model install` (plan 2026-11-08-laya-model-artifact.md).
   * Shipped config must NOT name a checkpoint (ADR-0025).
   */
  checkpoint?: string;
  /** Milliseconds to wait for a classify request before falling through to the
   * next stage (default 1500). Laya is local and fast; a short timeout prevents
   * the chain from stalling on a broken sidecar. */
  timeout_ms?: number;
  /** Mode: "shadow" writes Laya's decision into the decision log (ADR-0027 Phase 4)
   * without affecting the routed answer; "active" lets a vetted result take the
   * route (no confidence gate by default, ADR-0036). Default "shadow" when enabled. */
  mode?: 'active' | 'shadow';
  /** Live A/B snapshot (owner decision 2026-10-25): in active mode, when a
   * Laya answer takes the route, still run the cloud/ollama chain it
   * replaced DETACHED and log its answer as a `comparator` decision-log record
   * for the same input. Logging only — it never changes the route, the
   * classification cache, or the process-global classification source. Default
   * false; meaningless in shadow mode (the chain runs anyway and is logged). */
  compare_in_background?: boolean;
  /** Momentum observation (owner go 2026-10-29): prompts of up to 4 words with a
   * known previous category keep inheriting that category (short-prompt
   * momentum) — but with this flag Laya (and, with `compare_in_background`, the
   * chain) are asked about them DETACHED and the answers are logged as
   * `observation` / `observation-comparator` records. Logging only: routing,
   * cache and the process-global source are untouched. Cost note: the
   * observation runs whenever a momentum prompt occurs — in shadow mode, on
   * below-threshold answers and when Laya is down (the chain then answers in
   * shadow), and regardless of `compare_in_background` — so short prompts can
   * incur classifier spend. Default false. */
  observe_momentum?: boolean;
}

export interface Config {
  providers?: Record<string, ProviderConfig>;
  model_groups: Record<string, Group>;
  model_metrics: Record<string, Partial<Metrics>>;
  gdpval_builtin?: Record<string, number>;
  /** Router log level: error < warn < info < debug (ROUTER_LOG_LEVEL overrides
   * it). Release builds ship at "warn" or "error" (AGENTS.md §1). */
  log_level?: 'error' | 'warn' | 'info' | 'debug';
  /**
   * Optional external components, one block each, all following the contract
   * in src/integration.ts (plan 2026-11-08-optional-integrations-config.md).
   * Renamed from the top-level `classifier_laya` in 2.0 (no read alias).
   */
  integrations?: IntegrationsConfig;
  /**
   * Classifier configuration: the local chain, the cloud chain and the decision
   * log. Replaces the pre-2.0 `dynamic`-group keys and the top-level
   * `classifier_log` (read for one release with a warning, see config-loader.ts).
   * The key table with every path is src/config-keys.ts.
   */
  classifier?: ClassifierConfig;
  /**
   * Milliseconds after start before a scan counts as "settled" (model registry
   * loaded). Only a settled scan may confirm a smaller result refused by the
   * scan-sanity regression check. Default 60000.
   */
  scan_settle_ms?: number;
  /** Override the default first-token empty-response timeout (ms). */
  empty_response_timeout_ms?: number;
  /** Override the first-token timeout for reasoning/thinking models (ms). */
  reasoning_empty_response_timeout_ms?: number;
  /** Override the mid-stream inactivity timeout (ms), after the first content token. */
  stall_timeout_ms?: number;
  /** Max ms to WAIT for a rate-limited model whose reset time is known and
   * near (instead of burning the whole candidate chain and recording
   * failures on every other model). 0 disables waiting. Default 120s. */
  rate_limit_wait_max_ms?: number;
  /** Rate-limit backoff schedule in MINUTES (escalating per hit). Default [1,2,4,8,16,32,64,90]. */
  backoff_minutes?: number[];
  /** Soft-failure (empty response/stall) backoff schedule in ms. Default [30000,60000,120000,300000]. */
  soft_backoff_ms?: number[];
  /** Max simultaneous streams to a LOCAL model server (ollama/lm-studio), to prevent OOM crashes. Default 1 (serial). */
  ollama_max_concurrent_streams?: number;
  /**
   * Global model exclusion rules — applied to EVERY group before per-group
   * filtering. Lets a user opt out of paid OpenRouter models, specific costly
   * models (e.g. claude-fable-5), or whole providers, regardless of group.
   */
  exclude?: ExcludeRules;
  /**
   * Agent-capability tier prefixes — curated model-id families that must
   * never serve main-agent work (see src/agent-capability.ts for the
   * 2026-09-27 incident evidence: GDPval floors cannot keep small-but-
   * benchmark-capable models out). Matched against ANY path segment of the
   * model id, so provider re-hosts (e.g. openrouter/mistral/mistral-small-3-2)
   * are covered. Nothing ships (ADR-0025 Phase D: the list is a quality
   * judgement, not a Pi/scan capability flag) — set it in
   * router-config.user.json; layers REPLACE arrays (set the full list you
   * want). Absent/empty (the shipped default) = tier explicitly OFF. Like `exclude`, this
   * is user intent and is ALWAYS taken from the static layered config — the
   * dynamic-config whitelist in load() resyncs it.
   */
  non_agent_model_prefixes?: string[];

  /**
   * Provider circuit breaker (docs/plans/2026-10-06-provider-circuit-breaker.md,
   * D8/ADR-0026). Defaults live in code (provider-breaker.ts); the shipped
   * config carries NO entry — set overrides in router-config.user.json.
   * `enabled: false` is the kill switch for CLOUD providers (restores the
   * pre-breaker behaviour exactly); the local watchdog of ADR-0016 always
   * stays active. No provider names appear here — per-provider overrides
   * live in the user layer only, and the mechanism itself is provider-agnostic
   * (ADR-0025 class A).
   */
  provider_breaker?: BreakerConfig;

  /**
   * Quality-equivalence window (fraction of the best candidate's score,
   * e.g. 0.05 = 5%) applied by the `best` group method: candidates within
   * the window of the group's best score are treated as EQUALLY GOOD, and
   * the cheapest of them is picked first (cost ties broken by the LOWER
   * score — least overkill — since within the window quality is deemed
   * equivalent). Models outside the window keep pure score order behind
   * the pool (ADR-0023, owner decision 2026-10-04: score compression at the
   * top — opus-5-5 1900 vs sonnet-5-5 1844 vs glm-5-3 1644 — made `best`
   * converge on the single most expensive model). Absent/0 = off (pure
   * score ordering, previous behaviour).
   */
  best_quality_window?: number;
  /**
   * Enforced delegation (ADR-0007, revised 2026-09-20): shrink oversized
   * file-inspection tool results (`read`, `bash`) with a cheap summarizer
   * model (via a router group) BEFORE the main model sees them. Strictly
   * fail-open. Like `exclude`, this is user intent and is ALWAYS taken from
   * the static layered config — a dynamic config can never silently change it.
   */
  delegation?: DelegationConfig;
  /**
   * User override of the category→group mapping (task-type-balancing
   * Phase 3): `{ <category>: <group> }`, merged OVER the built-in
   * CATEGORY_TO_GROUP in src/content-classifier.ts. Only the seven known
   * categories are valid keys and only groups present in `model_groups`
   * are valid values — anything else is rejected with a warning at load
   * time and ignored. Absent = the built-in mapping applies unchanged.
   * Like `exclude`, this is user intent and is ALWAYS taken from the
   * static layered config — a dynamic config can never silently change it.
   */
  category_groups?: Record<string, string>;
  /**
   * Global cache-aware compaction settings (task-type-balancing Phase 5b):
   * `{ enabled, soft_tokens, hard_tokens, cache_ttl_s }`, OPT-IN — absent =
   * off (measurement only, which Phase 5a ships always-on). Setting
   * thresholds opts into the "compacting now would pay off" hints at cold
   * turn boundaries; `enabled: true` additionally compacts automatically
   * (only between turns, never mid-turn). Per-group overrides live on
   * `model_groups.<g>.context_budget` and win per field. Compaction runs on
   * a COLD cache only (over soft) or above `hard_tokens` regardless — a
   * warm paid cache is never thrown away. See src/context-compaction.ts.
   */
  context_budget?: ContextBudgetConfig;
}

/**
 * Cache-aware compaction settings (Phase 5b of
 * docs/plans/2026-10-05-task-type-balancing.md), globally and per group.
 */
export interface ContextBudgetConfig {
  /** Master switch: compact automatically at turn boundaries. Default false. */
  enabled?: boolean;
  /** Context size (tokens) that pays off to compact below WHEN THE CACHE IS COLD. 0/absent = off. */
  soft_tokens?: number;
  /** Context size (tokens) that compacts regardless of cache state. 0/absent = off. */
  hard_tokens?: number;
  /** Provider-cache TTL in seconds: an idle gap longer than this counts as a cold cache. */
  cache_ttl_s?: number;
  /**
   * Task-type balancing step 5c (docs/plans/2026-11-19-fresh-session-suggestion.md):
   * suggest (never force) a fresh session when the context cache stops paying
   * off. Default off; the switch only gates the SUGGESTION — the user-invoked
   * `/router fresh` command works regardless. See src/fresh-session.ts.
   */
  fresh_session?: { enabled?: boolean };
}

/**
 * Settings for the enforced-delegation result shrinker (src/delegation.ts).
 * All fields optional; omitted → disabled with defaults.
 */
export interface DelegationConfig {
  /** Master switch. Default false (fork's router-config.json opts in). */
  enabled?: boolean;
  /** Minimum joined text length of a tool result to be delegated.
   * Default 3500 (Portal/shunt-aligned: ~350 lines at ~10 chars/line —
   * below this the 10-30s delegation latency exceeds the savings). */
  min_chars?: number;
  /** Router group whose models summarize. Default 'bulk_reader'. */
  group?: string;
  /** Cap of raw text passed to the summarizer. Default 60000. */
  max_raw_chars?: number;
  /** Tool names whose oversized results get delegated.
   * Default ['read', 'bash'] — log evidence (2026-09-20): agent sessions
   * inspect files predominantly via bash (sed/grep/cat), so a read-only
   * default never fires. Set ['read'] to restore the original behavior. */
  tools?: string[];
  /** Pre-call block threshold for full-file reads, in lines (shunt's
   * SHUNT_MIN_LINES). Default 350; 0 disables pre-call blocking. */
  block_lines?: number;
  /** Router groups whose members never do full-file reads regardless of
   *  size (ADR-0007 escalation): expensive models orchestrate and reason;
   *  file inspection belongs to the cheap delegation group. Matched against
   *  the ACTIVE config's materialized model lists (scan output). Defaults
   *  to ['planning', 'code_complex'] (src/delegation.ts); an empty array
   *  disables the group check. */
  expensive_groups?: string[];
  /** Provider prefixes (e.g. 'pi-claude') whose models count as expensive
   *  regardless of group membership — for fixed (non-routed) sessions whose
   *  model never appears in any group list. Defaults to none. */
  expensive_providers?: string[];
}

/**
 * Personalized support/exclude rules.
 *
 * All fields are optional; omitted fields exclude nothing.
 * Patterns are glob-style ("openrouter/*", "*fable*"); "*" matches any.
 */
export interface ExcludeRules {
  /** Provider prefixes to exclude entirely (e.g. "openrouter" drops all OR/* refs). */
  providers?: string[];
  /** Model-ref patterns to exclude (e.g. "openrouter/*" drops all OR models,
   *  "claude-bridge/claude-fable-5" drops one specific model). */
  models?: string[];
  /**
   * Exclude all PAY-AS-YOU-GO (non-free) models from the given providers.
   * "openrouter" → keep only openrouter/*:free models, drop the rest.
   * Unlike excluding the provider outright, this preserves free tier models.
   */
  paid_models_from?: string[];
}

// ── Cache Types ───────────────────────────────────────────────────────────

/**
 * One failed main-session stream attempt, recorded by recordStreamFailure
 * (index.ts) into the cache.session_errors ring buffer. Single source of
 * truth for the status-line counter and /router errors (2026-09-27).
 */
export interface SessionError {
  ts: number;
  ref: string;
  reason: string;
  detail?: string;
  consequence: string;
  /** Recording process (per-project split 2026-10-03); absent in pre-split history. */
  pid?: number;
}

export interface Cache {
  gdpval_scores?: Record<string, number>;
  gdpval_scraped?: boolean;
  /**
   * Extraction version of the AA scrape that wrote gdpval_scores
   * (scan-runner SCRAPE_VERSION). A mismatch forces one fresh scrape so
   * fixed extractors refresh stale caches (Task-0 identity audit
   * 2026-10-12 + Sourcery PR #66 round).
   */
  scrape_version?: number;

  /**
   * Per-slug capability profile from the Artificial Analysis scrape
   * (ADR-0023 round 2, docs/plans/2026-10-04-aa-multi-benchmark-sourcing.md).
   * Same additive-merge lifecycle as gdpval_scores: setCache merges,
   * absent column = null (gdpval fallback), never 0.
   */
  capability_profiles?: Record<
    string,
    { gdpval?: number; briefcase?: number; coding?: number; reasoning?: number }
  >;

  /**
   * Per-slug PROVENANCE from the Artificial Analysis scrape (Task-0
   * identity audit 2026-10-12): the creator (vendor) and raw displayName
   * of the leaderboard row behind each score key. Additive-merge lifecycle
   * like gdpval_scores / capability_profiles; never gates routing — it
   * exists so identity audits can verify a score belongs to the model it
   * claims (the apodex-1.1-mini and qwen3-8-27b defects were invisible
   * offline because the scraper discarded the creator field).
   */
  gdpval_provenance?: Record<string, { creator?: string; displayName?: string }>;
  /**
   * Leaderboard rows the scrape could not join authoritatively, as read, keyed
   * by AA's stable row id: a slug only derived from the name, or none at all
   * (docs/plans/2026-12-21-gdpval-identity-join.md). Same retention as the
   * other score stores; never gates routing — it exists so a wrong or missing
   * join can be debugged and corrected offline from the real rows.
   */
  gdpval_unjoined?: Record<string, UnjoinedGdpvalRow>;
  /**
   * GDPval Elo per effort level, keyed `slug@level` (ADR-0039,
   * docs/plans/2026-12-21-effort-aware-benchmark.md). The plain
   * gdpval_scores keep the highest variant; only the level-aware lookup
   * reads this record. Same retention as the other score stores.
   */
  gdpval_levels?: Record<string, number>;
  /**
   * The capability columns per effort level, keyed `slug@level` (ADR-0039);
   * the profiles keep the per-column maximum over the levels. Only the
   * level-aware lookup reads this record; the drift alarm counts the plain
   * profiles. Same retention as the other score stores.
   */
  capability_levels?: NonNullable<Cache['capability_profiles']>;
  /**
   * Per store, per row: when the last AA scrape contained it and how many
   * non-partial scrapes missed it since. Drives the retention of rows a
   * scrape does not contain (docs/plans/2026-12-21-score-store-retention.md).
   */
  score_last_seen?: Partial<Record<ScoreStoreName, LastSeen>>;
  /**
   * Per store, the SCRAPE_VERSION whose one-time purge already ran. Kept apart
   * from `scrape_version`: that stamp can be withheld for many scrapes, and the
   * purge must not repeat on each of them.
   */
  score_purged_version?: Partial<Record<ScoreStoreName, number>>;
  /**
   * Slugs in gdpval_scores that are Ollama ESTIMATES, not AA rows. They are
   * regenerated by every model scan, so a score scrape removes them instead
   * of aging them (an aged estimate can shadow a real AA row).
   */
  gdpval_estimated?: string[];
  /** The last AA scrape's diff per store, shown in /router status. */
  score_scrape_last?: ScrapeSummary;
  /**
   * Per capability column: how many profiles the last good scrape gave it and
   * whether the latest scrape stopped filling it (src/capability-drift.ts).
   * Not a score store: a plain state record, replaced by every scraping scan.
   */
  capability_column_fill?: CapabilityColumnFill;
  models_cached?: string;
  available_models?: AvailableModel[];
  benchmarks?: Record<string, number>;
  cost_mux?: Record<string, number>;
  cost_mux_last_bump?: Record<string, string>;
  lastScanTimestamp?: number;
  exhausted_keys?: Record<string, number>; // "provider:keyIdx" → exhausted_until timestamp
  openrouter_pricing?: Record<string, { input: number; output: number }>; // provider/modelId ref → $/1M
  usage_log?: UsageLogEntry[]; // token usage history
  /** Ring buffer of main-session stream failures (single source of truth for
   * the status-line error counter and /router errors — src/session-errors.ts). */
  session_errors?: SessionError[];
  // Budget tracking for subscription providers. Nothing currently writes to
  // this — there is no live API to query remaining subscription quota (see
  // docs/adr/0003-reject-live-subscription-usage-api.md). The field and the
  // hasBudget()/filterByBudget() logic that reads it stay in place as a hook
  // a future local-usage-log-based tracker could populate.
  budget_cache?: Record<
    string,
    {
      // provider → budget info
      remaining_tokens?: number;
      window_type?: 'hourly' | 'daily' | 'monthly';
      window_reset?: number; // timestamp when window resets
      last_checked?: number; // timestamp of last check
    }
  >;
  /** LLM-assisted model→gdpval-slug matches (3rd-tier fallback in lookupGdp). */
  model_score_cache?: Record<string, string>;
  /**
   * Per-model consecutive-failure tracking. Keyed by "provider/id" ref.
   * See src/model-health.ts. Failures decay after HEALTH_DECAY_MS (15 min).
   */
  model_health?: Record<string, { fails: number; last_fail: number }>;
  /** Classifier-chain health, kept apart from `model_health` (routing). */
  classifier_health?: Record<string, { fails: number; last_fail: number }>;
  /**
   * Local models that answered a classifier call with HTTP 501
   * "structured output is unavailable" (e.g. Ollama's MLX backend rejects
   * JSON-schema calls). Keyed by local model name, value = observation
   * timestamp. The classifier skips these as primary; entries expire after
   * CLASSIFIER_NO_SCHEMA_TTL_MS (24h) so a backend upgrade that adds
   * schema support self-heals.
   */
  classifier_no_schema?: Record<string, number>;
  /**
   * ADR-0030 Option 1: user corrections of the classifier's category, keyed by
   * the exact prompt text after the HINT head (src/hint-corrections.ts). User
   * data: listed and cleared with /router corrections.
   */
  hint_corrections?: Record<string, { hintType: 'category'; target: string; savedAt: string }>;
  /**
   * false marks a scan cache that never had a router-config.dynamic.json
   * (test fixtures). Absent means a valid cache implies the file should exist
   * and is regenerated when missing.
   */
  dynamic_config_expected?: boolean;
  /**
   * Last scan refused by the scan-sanity regression check (survivor count,
   * previous snapshot count, time). A second scan with the same result is
   * accepted as a real shrink.
   */
  scan_sanity_refusal?: { survivors: number; previous: number; at: number };
  /**
   * Learned blocklist (ADR-0008): models whose failures matched a
   * known-permanent signature, keyed by "provider/id" ref. Tier-2 entries
   * expire after BLOCKLIST_TTL_MS (7 days) from last_seen; entries flagged
   * `permanent` never expire (plan 2026-11-16-permanent-blocklist-no-ttl).
   * See src/model-blocklist.ts.
   */
  model_blocklist?: Record<
    string,
    {
      reason: string;
      code: number;
      signature: string;
      first_seen: number;
      last_seen: number;
      occurrences: number;
    }
  >;
  /**
   * Tier-2 failure streaks (ADR-0008): consecutive failures per ref with the
   * same unknown signature, reset by a success or a different signature.
   */
  model_failure_streaks?: Record<
    string,
    {
      signature: string;
      count: number;
      first_seen: number;
      last_seen: number;
    }
  >;
  /**
   * Provider circuit breaker (provider-breaker.ts), keyed by provider id:
   * counting evidence per distinct model ref (timestamp + D1 evidence kind),
   * the open expiry, and how many times the breaker has tripped since the
   * last success (ladder position). Replaces the local-only watchdog state
   * of ADR-0016; a stale `local_provider_health` left in an old cache file
   * is ignored. VOLATILE (plan D7): stripped on save and ignored on load —
   * a restart is the standard remedy for a wedged provider and must never
   * re-open a breaker the restart just fixed.
   */
  provider_breaker?: Record<
    string,
    {
      evidence: Record<string, { at: number; kind: string }>;
      open_until?: number;
      trip_count: number;
    }
  >;
  /**
   * Persisted breaker telemetry (plan D7): trips, last trip time and
   * avoided hops per provider — the tuning evidence that outlives the
   * volatile open state above. Survives restarts.
   */
  provider_breaker_stats?: Record<
    string,
    {
      trips: number;
      avoided_hops: number;
      last_trip_at?: number;
    }
  >;
  /**
   * Verified-working cloud models for the classifier's cloud chain.
   * Populated by probeAndCache() at scan time (a quality probe with real
   * classification cases — incl. the HINT-narration trap — filters out
   * broken/unavailable and misclassifying candidates). Reused by the
   * classifier until the next /router
   * scan regenerates the cache. Empty array = probe ran but all failed;
   * absent = probe hasn't run yet this scan cycle.
   */
  classifier_cloud_models?: string[];
  /** Probe-surface signature the cached list was recorded under (see classifier-cloud-probe.ts). */
  classifier_cloud_probe_sig?: string;
  /**
   * Probe-verified LOCAL classifier chain (ADR-0025 C): Ollama model names in
   * size order, written at scan time by probeLocalClassifierCandidates.
   * [0] is the primary, [1] the fallback; absent = not probed yet (the
   * classifier then uses the unprobed candidate order), empty = probed and
   * nothing qualified.
   */
  classifier_local_models?: string[];
  /**
   * When classifier_local_models was last probed and for which candidates
   * (size order) — lets a scan reuse a fresh result instead of spending GPU
   * time on every session start.
   */
  classifier_local_probe?: { at: number; candidates: string[] };
}

// ── Provider Discovery Types ────────────────────────────────────────────

export interface ProviderDef {
  // NOTE (ADR-0022): the credential fields (env-var names, auth-store keys,
  // pass-store patterns, CLI auth files, catalog endpoints, auth-header
  // builders, the scan model filter) were removed — pi owns credential
  // resolution and the router no longer scans provider catalogs.
  local?: boolean; // ollama/lm-studio — no key needed
  billing?: string; // default billing type
  baseUrl?: string; // API base URL for pi provider registration
  api?: string; // pi API type (e.g. "anthropic", "openai-responses", "qwen")
  /**
   * Another provider key whose Pi-registry pricing applies to this one too —
   * for a provider that is the SAME upstream API/account under a different
   * router-internal key (e.g. mistral-zai is Mistral "Le Platform" with a
   * separate API key, not a separate service — see its PROVIDER_MAP entry).
   * Pi's own model catalog only ever registers the primary key (mistral),
   * never the router-internal alias, so registryCost() retries under this
   * provider when the direct lookup finds nothing — otherwise every model
   * from an aliased provider is permanently priced as the scan's
   * cost_per_m:0 placeholder (ADR-0006 "F3"), never the real price.
   */
  pricingAlias?: string;
  /**
   * Prefix this provider puts in front of the model ids it hosts for another
   * vendor (e.g. a re-host that namespaces its upstream's models as
   * "<vendor>-<model>"). Slug normalisation strips it so the upstream's
   * GDPval slug matches. Protocol knowledge about HOW the provider names
   * models (ADR-0025 class A) — it never admits or ranks a model.
   */
  modelIdVendorPrefix?: string;
  /**
   * Id prefix under which this provider lists its own meta-routers — entries
   * that pick an upstream model per request instead of being one model (an
   * "auto"/"free" router). A router has no stable context window or quality,
   * so it must not be asked to continue a tool loop or hold a compacted
   * context. Protocol knowledge about HOW the provider names its routers
   * (ADR-0025 class A) — it never admits or ranks a model.
   */
  metaRouterIdPrefix?: string;
}

// ── Utility Types ────────────────────────────────────────────────────────

/**
 * Declared spend allowance for one provider (budget pacing, Phase 4 of
 * docs/plans/2026-10-05-task-type-balancing.md). Structural twin of
 * src/budget-pacing.ts's runtime-validated ProviderBudget — the config type
 * lives here so `providers.<p>.budget` type-checks in Config.
 */
export interface ProviderBudget {
  /** Allowance per window; must be > 0. */
  amount: number;
  /** 'tokens' counts usage_log tokens (incl. cacheRead, Phase 5a); 'usd' estimates spend via the blended effCost. */
  unit: 'usd' | 'tokens';
  /** Only 'month' is supported today. */
  period: 'month';
  /** Day of month (1-31) the window starts; clamped to shorter months. */
  reset_day: number;
}

export interface ModelRef {
  provider: string;
  modelId: string;
}

/**
 * Real capabilities of a discovered model, as reported by the provider's
 * /v1/models (or Ollama /api/tags) endpoint. Normalized from the various
 * provider-specific shapes (Mistral capabilities.vision, OpenRouter
 * architecture.input_modalities, etc.) into one common form.
 *
 * All fields optional — providers don't all report every capability.
 * Consumers (registerGroupModels) fall back to conservative defaults when
 * a field is absent, so a partially-populated record is always usable.
 */
export interface ModelCapabilities {
  /** Supports image input. False is authoritative (provider says no); undefined = unknown. */
  vision?: boolean;
  /** Supports reasoning/thinking output. */
  reasoning?: boolean;
  /** Max context window in tokens, if the provider reports one. */
  contextWindow?: number;
  /** Max output tokens per request, if reported. */
  maxTokens?: number;
  /**
   * Local runtimes only (Ollama /api/show `capabilities`): true when the model
   * generates text. Undefined = the runtime reported no capability list
   * (unknown, NOT false) — the local classifier derivation (ADR-0025 C1)
   * keeps unknown models and lets the probe decide.
   */
  completion?: boolean;
  /** Local runtimes only: true for embedding-only models (never a classifier). */
  embedding?: boolean;
  /** Local runtimes only: parameter count in billions (Ollama `details.parameter_size`). */
  parameterSizeB?: number;
}

/**
 * One discovered model. `cost_per_m` is always present (0 for local/free, and
 * a PLACEHOLDER 0 for scanned models: a registry price overrides it, ADR-0011);
 * `capabilities` is optional and populated only when the scan could extract
 * real values from the provider's models endpoint.
 */
export interface AvailableModel {
  id: string;
  provider: string;
  cost_per_m: number;
  capabilities?: ModelCapabilities;
}

export interface ModelWithLimits {
  ref: string;
  limited: boolean;
  rank: number;
  /** Ranking reason in a `best` group (see rank-explain.ts); display only. */
  why?: string;
}

/** One ranked candidate of a group pool, as resolved at decision time.
 * Metrics and flags mirror the `[routing]` debug line (routing.ts
 * formatGroupDecision): refs and numbers only, never prompt text. */
export interface PoolCandidate {
  ref: string;
  gdp: number | null;
  cost: number | null;
  /** Present for method 'best' (the column the group ranks by). */
  score?: number;
  flags: string[]; // 'unhealthy' | 'limited' | 'paced'
}

/** The pool a GroupResolution came from (route 2 of the pool replay:
 * written into the decision log by the resolve glue). */
export interface GroupPool {
  group: string;
  method: string;
  candidates: PoolCandidate[];
}

export interface GroupResolution {
  selected: string;
  candidates: string[];
  /** The group whose candidates actually served (set by resolveGroup). */
  group?: string;
  /** The originally requested group name; Router.resolve stamps it on every
   * non-null return, so a cascade keeps the fallback's serving group while
   * still recording what was asked for. */
  requestedGroup?: string;
  /** Ranked pool with metrics; attached by resolveGroup. */
  pool?: GroupPool;
}

// ── Cost Tracking Types ────────────────────────────────────────────────

/**
 * One completed assistant step in the persistent usage_log. `tokens` is the
 * TOTAL the model processed (input + output + cacheRead + cacheWrite — Phase
 * 5a: input+output alone undercounted long agentic contexts ~40x);
 * cacheRead/cacheWrite are recorded separately (omitted when the provider
 * reports none) so cache hit rates are derivable per window.
 */
export interface UsageLogEntry {
  ref: string;
  tokens: number;
  ts: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export interface CostMetrics {
  totalCost: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  /** Provider-reported cache reads/writes this session (Phase 5a). */
  totalCacheReadTokens?: number;
  totalCacheWriteTokens?: number;
  requestsByModel: Record<string, number>;
  costByModel: Record<string, number>;
  /** Per-model token split for the /router cost report (audit depth, 2026-09-27). */
  tokensByModel?: Record<
    string,
    { in: number; out: number; cacheRead?: number; cacheWrite?: number }
  >;
}
