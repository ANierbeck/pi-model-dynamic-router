# ADR-0038: The effort level is a scoring dimension of one model identity, and the persisted group list stays level-independent

## Status

Accepted (2026-12-22, owner decision). Step 0 of
[`docs/plans/2026-12-21-effort-aware-benchmark.md`](../plans/2026-12-21-effort-aware-benchmark.md).
Cites ADR-0010 and ADR-0012 without editing them (§12): this ADR carves out
one case from ADR-0012's Decision 3 and departs from one consequence of
ADR-0010. Measurements:
[`docs/research/2026-12-21-effort-variant-coverage.md`](../research/2026-12-21-effort-variant-coverage.md).

## Context

AA publishes benchmark values per effort level. The GDPval page carries 37
families with 2–5 level rows (median spread 285 Elo, max 652); the models
leaderboard carries the capability columns per level for 20–24 families
(median spread 305 briefcase, 564 coding, 14.6 reasoning). Since the identity
join (PR #253) the GDPval extractor discards the lower variants, and since
PR #257 the capability profiles store each column's maximum across variants.
The router therefore credits every model with its max-effort values, while Pi
runs each turn at a selectable thinking level (`clampThinkingLevel`,
pi-ai 1.10.0): Claude Sonnet 5.5 at `low` is credited GDPval 1838 (measured
1185) and coding 1955 (measured 606).

Two accepted decisions stand in the way of storing per-level values naively:

- ADR-0012 Decision 3: "Score-different twins stay distinct" — scores are
  part of model identity, and different scores mean different models.
- ADR-0012 Decision 5: dedup and cluster collapse run on the slug BEFORE the
  gates, so one model never yields several candidates.
- ADR-0010: "Display, live and persist agree by construction" — one rule set
  produces the persisted group list and the live pool, and live resolution
  intersects with the persisted `g.models`.

## Decision Drivers

- One model, one candidate: the effort level is a run-time setting of the
  same Pi identity, not a second model. A level-keyed duplicate would break
  the cluster collapse and the failover order.
- The persist path has no turn: `generateDynamicConfig` runs at scan time and
  cannot know a level. Live resolution intersects with the persisted group
  list, so that list must contain every model any level could admit.
- Floors become relative to the scored pool (owner decision 2026-12-21,
  `docs/plans/2026-11-24-relative-group-thresholds.md`). A pool-relative gate
  is level-dependent twice over: the level changes both the candidates'
  scores and the pool that sets the floor. The persist path must not apply it.
- AA publishes no per-effort cost (research note §5), so the level moves
  quality only; pricing and billing stay per model.

## Options Considered

1. **Score only the effective level, discard the rest.** Rejected: the store
   is written at scrape time, which has no turn; the router would have to
   pick one level arbitrarily and would still be wrong at every other level.
2. **One identity per level** (follow ADR-0012 Decision 3 to its end: a
   level-keyed score difference makes a distinct model). Rejected: one Pi
   model would yield several candidates or break the dedup-before-gates
   invariant; failover, cooldowns and the decision log track models, not
   (model, level) pairs.
3. **Level as a scoring dimension of one identity** (chosen): the stores keep
   `slug@level` keys next to the plain `slug` key, and the lookup picks the
   entry for the turn's effective level. Identity stays what Pi resolves;
   only the value depends on the level.
4. **Persist per-level pools.** Rejected: `router-config.dynamic.json` would
   grow one group list per level, the config surface (ADR-0034) would carry
   level-keyed groups, and regeneration would still have to pick a canonical
   level for display.

## Decision

1. The effort level is a **scoring dimension of one model identity**. This is
   a carve-out from ADR-0012 Decision 3: score-different *twins* remain
   distinct identities, but score differences caused by the *effort level*
   belong to the same identity. ADR-0012's mechanics are kept: every lookup
   goes through `resolveSlug` (strip `@level`, resolve the base slug, then
   pick the level); dedup and the same-provider cluster collapse run on the
   plain slug BEFORE any level lookup; an explicit `null` on the base slug
   excludes every level; the token-set fallback, the self-heal and the
   scan-sanity counts treat `@level` keys as part of their base slug.
2. **Store layout.** The plain `slug` key keeps today's meaning — the highest
   measured variant (per column for the capability profiles) — so every
   existing reader is unchanged. `slug@level` keys sit next to it, written by
   the same scrape (GDPval from the GDPval page, filled from the models page;
   the capability columns from the models page).
3. **Lookup.** The effective level is pi-ai's `clampThinkingLevel(model,
   requested)` — the level Pi will actually run. The value is
   `slug@<effective>`; without an entry for that level the nearest measured
   level applies, the lower one first, then the higher one. A family with
   variant entries never falls back to its plain key (that is the overestimate
   this ADR removes); a family without variant entries keeps its plain value.
   The fallback runs per store: GDPval and each capability column resolve
   independently.
4. **The persisted group list is level-independent.** Persist keeps the plain
   (highest-variant) values — never below any level's value — and does not
   apply the level- and pool-dependent quality gates (the relative floors),
   so it stays a superset of every level's live pool. This departs from
   ADR-0010's consequence "Display, live and persist agree by construction":
   agreement now holds per level (live and display resolve at the turn's
   effective level; persist is the max-effort superset). ADR-0010 itself is
   not edited (§12); the parity test gains level cases.
5. **Drift alarm and retention** count plain slugs; `@level` entries follow
   their base slug in the retention diff (same scrape, same rows). A
   `SCRAPE_VERSION` bump re-reads both stores once.

## Consequences

- The same group can admit a different pool at `low` than at `max`, and the
  decision log and pool replay must record the effective level to stay
  reproducible.
- Level-aware gates must not land before the relative floors
  (`docs/plans/2026-11-24-relative-group-thresholds.md`): with today's
  absolute floors, `design` would admit nobody at `medium`.
- A level-aware `score_by` column reaches the `min_score` gate only together
  with that gate's pct form (owner decision 2026-12-22, same plan).
- Persisted group lists stop shrinking when a high-effort scrape runs: a
  model dropped at `max` effort stays persisted and can still be admitted at
  a lower level — at the price that `/router` display of a persisted group
  and a live pool at a low level can name models the live gate would refuse.
- The store roughly doubles its entry count for multi-level families (29 of
  217 slugs on the models page); single-variant families are unchanged.
