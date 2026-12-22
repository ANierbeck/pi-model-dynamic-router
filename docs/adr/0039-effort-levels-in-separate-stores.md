# ADR-0039: Effort-level values live in their own stores, not next to the plain keys

## Status

Accepted (2026-12-22, owner decision). Corrects the storage layout of
ADR-0038 Decision 2; ADR-0038 is not edited (§12) and keeps every other
decision.

## Context

ADR-0038 Decision 2 says: the plain `slug` key keeps its meaning and
`slug@level` keys "sit next to it" in the same stores. Step (b) of
[`docs/plans/2026-12-21-effort-aware-benchmark.md`](../plans/2026-12-21-effort-aware-benchmark.md)
checked that against the code before writing it: `cache.gdpval_scores` has
37 references in `src/`, and three of them iterate every key —
`buildGdpvalIndex` (the token-set fallback), `getSlugCanon` / `matchSlug`
(the fuzzy slug resolution) and `populateLlmMatches` (the LLM candidate
list). Next to the plain keys, an `@level` entry would be read as a model.
ADR-0038 itself requires that the token-set fallback never sees one. See
research note §10
([`docs/research/2026-12-21-effort-variant-coverage.md`](../research/2026-12-21-effort-variant-coverage.md)).

## Options Considered

1. **Same map, guard every reader.** Keep the layout of ADR-0038 and filter
   `@` in each iterating site. Rejected: more surface, and every future
   reader of the store has to remember the filter.
2. **A separate record per measure** (chosen).

## Decision

1. The per-level values are stored in their own records of the scan cache:
   `gdpval_levels` for GDPval, and, in step (c), `capability_levels` for the
   capability columns. Keys are `slug@level` (`effortKey(slug, level)`).
2. The plain stores (`gdpval_scores`, `capability_profiles`) are unchanged:
   same keys, same meaning (the highest measured variant), no `@` key. No
   existing reader changes.
3. Only the level-aware lookup (step d) reads the level records. It still
   goes through `resolveSlug` for the base slug, as ADR-0038 Decision 1
   requires.
4. The level records are score stores of the retention diff
   (`SCORE_STORES`): a row is the `slug@level` entry, written by the same
   scrape as its plain counterpart. The drift alarm still counts the plain
   `capability_profiles` only (plan solution 6) — it has no level keys to
   miss.

All other decisions of ADR-0038 stand: the effort level is a scoring
dimension of one identity, the lookup clamps to the effective level and falls
back to the nearest lower measured level, and the persisted group list is
level-independent.

## Consequences

- The cache grows by two records instead of changing the shape of two.
- A level entry can exist without a plain entry only if a scrape wrote one
  without the other; the level-aware lookup treats the plain key as the
  fallback for a family without level entries, so the two stay independent.
- `gdpval_levels` appears in the rollback copy and in `/router status`'s
  scrape line like the other score stores.
