# The planning group admits no candidate from the current pool

**Status:** proposed (2026-12-22) — owner decided on 2026-12-22 to wait for
pi 1.11.0 coverage; no threshold or gate change now. Root cause proven by
probe against the live cache. Sibling plans:
[resolve fallback not visible](2026-12-22-resolve-fallback-not-visible.md)
(the candidates `resolve_model_group` shows come from the fallback cascade),
[versioned-ref slug resolution](2026-12-22-versioned-ref-slug-resolution.md).

**Verified against:** `main` @ `cc4e2c3` (2026-12-22); shipped
`router-config.json` and the user/dynamic layers (the `planning` config is
identical in all three); `dist/.cache/scan-cache.json` at SCRAPE_VERSION 6,
last scrape 2026-12-22T15:32:22Z (110 `capability_profiles`, 280
`gdpval_scores`); `src/routing.ts` `scoreColumnGateFailure` (L145) and
`applyGroupFilters` (L340, `require_score_column` ~L416, `min_score`
~L522); probes `/tmp/probe-planning-pool.ts` and
`/tmp/probe-planning-filter.ts` (scratch, may be deleted). NOT checked:
whether the absent 5.5 profiles are a retention defect (open decision 3).

## Problem

`resolve_model_group("planning")` displays candidates, but the `planning`
group itself resolves empty: all 17 refs of the persisted pool fail its
gates. The group config (identical in the shipped, user and dynamic layers):

- `score_by: "reasoning"`, `require_score_column: true`, `min_score: 35`
- `fallback_groups: ["code_complex", "standard", "simple"]`

Probe over the persisted pool + scan cache: only four pool refs carry a
`reasoning` value at all — `mistral-5-0-flash` 25.86, `mistral-5-0-nano`
21.13, `claude-haiku-5-5` 25.32, `zai-glm-5-3-flash` 14.92 — all below the
35 floor; the other 13 refs are null and fail `require_score_column`.
`applyGroupFilters(refs, planning, merged)` returns `[]`. The safety valve
works as designed: with the reasoning column deleted from the cache,
`hasCapabilityData('reasoning')` is false and the gate stands down (all 8
candidate refs kept) — so the emptiness is data-driven, not a gate bug.

Cache-wide only 14 of the 110 capability profiles have `reasoning >= 35`
(top: `claude-opus-5-6` 69.85, `claude-fable-5-2` 69.53,
`claude-sonnet-5-6` 62.2, `gemini-4-neon` 61.72, `gpt-6-3-astra` 59.52,
`gemini-4-carbon` 59.24) — and none of those models is in the Pi pool: the
5.6 models have no Pi host entry until the deferred 1.11.0 alignment round,
the others are not served. Additionally `claude-opus-5-5` and
`claude-sonnet-5-5` have NO capability profile in the current cache at all,
while `claude-haiku-5-5` has one (`reasoning` 25.32) — whether that absence
is legitimate score-store retention or a defect is unverified.

So the group is empty for two independent reasons: (a) too few pool models
carry a `reasoning` column at all, (b) the few that do sit below the
`min_score` floor. The candidates the tool displays come from the fallback
cascade — that display defect is its own plan.

## Solution

Proposal — the gate semantics themselves are configured and tested behaviour;
this is a data-coverage and threshold problem:

1. Clarify the data first: whether the missing 5.5 profiles are a retention
   defect (compare against the pre-retention cache / scrape history). If yes,
   that is its own plan (AGENTS.md §11) and lands before any threshold change.
2. Owner picks the threshold/column strategy (open decisions 1–2): lower
   `min_score` so the four measured refs pass, switch `score_by` to a
   better-covered column or a blend, or wait for coverage — plan
   [2026-12-21-score-sources-for-new-models.md](2026-12-21-score-sources-for-new-models.md)
   (second AA source) and the 1.11.0 host alignment bring Mistral 5 and
   Claude 5.6 into the pool with `reasoning` values.
3. Whatever is picked lands red-first (§4) with a regression test that
   exercises the gate, plus the config/docs updates.

## Open decisions

1. **Decided 2026-12-22:** keep `min_score: 35` and `score_by: reasoning`
   while waiting for pi 1.11.0 coverage; revisit after the alignment round.
2. **Decided 2026-12-22:** `require_score_column: true` stays strict during
   the wait; no GDPval fallback for unprofiled models.
3. **Decided 2026-12-22:** investigate the 5.5 profile absence separately
   before any threshold change; whether it is a retention defect is still
   unverified.
