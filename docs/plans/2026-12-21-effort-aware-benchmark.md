# The router's quality measure ignores the effort level the routing runs at

**Status:** approved 2026-12-22 (owner: decisions 1–5 and ADR-0038 accepted);
steps (a)–(d) and (g) done, (h) partly done, (e)/(f) not started. The data
layer and `/router levels` merged in PR #256 (`a020886`). Proposed 2026-12-21.
Revised the same day after the owner
discussion: solutions 1, 2 and 4 agreed in direction; the group floors move
with the benchmark (relative floors), a problem that lives in its own plan,
[`2026-11-24-relative-group-thresholds.md`](2026-11-24-relative-group-thresholds.md).
Revised again 2026-12-22 after PR #257: the capability columns now come from
the AA models page, which carries them **per effort level**, so the former
"capability columns stay single-variant" limit is gone and the columns are in
scope (solution 1b).
Supersedes [`2026-11-24-gdpval-effort-variant.md`](2026-11-24-gdpval-effort-variant.md)
(its premise — the bare slug carries the Low variant — no longer holds since
the identity join, PR #253). Sequences AFTER
[`2026-12-21-builtin-scores-vs-current-aa.md`](2026-12-21-builtin-scores-vs-current-aa.md)
(PR #255, decision 1 open). Measurements:
[`docs/research/2026-12-21-effort-variant-coverage.md`](../research/2026-12-21-effort-variant-coverage.md)
(§8 for the models page).

**Problem:** The router gives every model ONE value per measure, taken from
its highest effort variant, although AA publishes values per effort level and
the routing itself runs at a selectable thinking level.

- **GDPval:** of the 323 AA rows (2026-12-21, morning), 43 families carry 2–5
  effort variants, median spread 285 Elo, max 652. The extractor discards the
  lower variants (`shadowed`), the score keys carry no effort, and the group
  decision (`min_gdpval` floors, score sort) never sees the request's level.
  `claude-sonnet-5-5` at `low` is credited 1838 although the measured value
  is 1185, and it crosses the `design` floor (1600) only on paper.
- **Capability columns** (since PR #257): `buildCapabilityProfiles` stores each
  column's maximum across a slug's variants. On the models page 24 families
  carry `briefcase` and `coding` at ≥2 levels (median spread 305 and 564), 20
  carry `reasoning` (median 14.6). `claude-sonnet-5-5` sorts in `code_complex`
  with coding 1955 (max) where `low` measures 606, and passes `planning`'s
  `min_score: 35` with reasoning 45.2 where `low` measures 21.3.

**Solution:**

1. **Store every effort variant** — one level parser, two sources. Both keep
   the plain `slug` key with today's meaning (highest variant; per column for
   the profiles), so the plain-key readers keep their meaning, and add
   `slug@level` entries in their OWN records
   ([ADR-0039](../adr/0039-effort-levels-in-separate-stores.md): the plain
   stores have readers that iterate every key; `gdpval_levels` and, in step
   (c), `capability_levels`).
   - **Level parser (shared).** Input: the variant text of a source — the
     parenthesis of a GDPval display name, or the models page's `suffix`.
     Split on commas; the level is the token among
     `minimal`/`low`/`medium`/`high`/`xhigh`/`max` (case-insensitive);
     "Default Fallback" is a marker, not a level ("High, Default Fallback" is
     `high`); `Non-reasoning` → `off`; `Reasoning`, dates, "Beta",
     "Based on …", "Persistent", "64K Context" carry no level and stay on the
     plain slug. AA publishes one `Minimal` record today, so `minimal` is in
     the vocabulary.
   - **1a. GDPval:** `gdpval_levels['slug@level']` from the GDPval page
     (37 families with ≥2 level rows — the broader per-level GDPval source).
     The models page's `gdpval-aa-normalized` carries identical values (152 of
     152 compared,
     [`2026-12-21-benchmark-source-selection.md`](../research/2026-12-21-benchmark-source-selection.md) §4), keyed by slug,
     and fills a `slug@level` the display-name join missed.
   - **1b. Capability columns:** `capability_levels['slug@level']` from the
     models page records (the only per-level source for `briefcase`, `coding`,
     `reasoning`). Same column rules as PR #257 (catalog rule for `coding`,
     `max` across the coding evaluations, 0 = not measured); only the
     per-slug maximum across variants becomes a per-level entry plus the
     plain key.
2. **Effort-aware lookup** (`lookupGdp` and `lookupCapability` in `src/metrics.ts`). Per
   candidate:
   1. *Effective level* = pi-ai's `clampThinkingLevel(model, requested)`
      (pi 1.10.0: an unsupported level clamps up first, then down; a model
      without `reasoning` runs at `off`). This is the level Pi will actually
      run; the router computes it before the choice instead of Pi after it.
   2. *Value at that level*: `slug@<effective>`.
   3. *No entry for that level* (e.g. `minimal` for most families, or a
      family AA measured only at some levels): the nearest measured level,
      the LOWER one first, then the higher one. Never the plain slug for a
      family that has variant entries in that store — the plain key is the
      highest variant, exactly the overestimate this plan removes.
   4. *No variant entries at all* (111 of 214 GDPval families; most slugs on
      the models page): the plain slug, then the builtin (the #255 order),
      then unscored.
   The fallback runs per store: a family can have GDPval variants but a
   single capability record, or the reverse (GPT-6.3 Astra has capability
   values per level and no GDPval at all).
3. **The group decision sees the level.** `resolveGroup` /
   `applyGroupFilters`, the score sort and the `score_by` column sort receive
   the turn's thinking level and use the level-resolved values, so the same
   group can admit a different pool at `low` than at `max`. The classifier's
   GROUP choice is unchanged. The decision log and the pool replay record the
   effective level so a decision stays reproducible. The persist path
   (`generateDynamicConfig`, ADR-0010) has no turn. Live resolution
   intersects with the persisted group list (`resolveGroup`,
   `src/routing.ts`), so the persisted list must be a superset of every
   level's pool: persist keeps the plain (highest-variant) values — never
   below any level's value — and must not prune by the level- and
   pool-dependent quality gates (the relative floors). Otherwise a model the
   scan dropped at max effort could never be admitted at a lower level whose
   relative floor it passes. This departs from ADR-0010's "display, live and
   persist agree by construction" and is recorded in ADR-0038 (step 0).
4. **Floors move with the benchmark.** Owner decision 2026-12-21: no fixed
   floor numbers; floors are relative to the scored pool. Handled by
   [`2026-11-24-relative-group-thresholds.md`](2026-11-24-relative-group-thresholds.md),
   whose pool base is computed with THIS plan's level-aware values.
   Sequencing constraint: level-aware gates (step d) must not land before
   relative floors. With today's absolute floors `design` (1600) admits
   nobody at `medium` (Opus 5.5 1593, Sonnet 5.5 1329, Haiku 5.5 1285), and
   every such turn would fall through to the fallback group. The same holds
   for `planning`'s absolute `min_score: 35` on `reasoning`: the
   relative-thresholds plan covers `min_gdpval` and the `score_by` band but
   not `min_score` (open decision 4).
5. **Cost stays per model.** The AA payloads carry no per-effort cost;
   effort remains a quality lever (research note §5).
6. **The drift alarm counts plain slugs.** `assessCapabilityColumns` (PR #257)
   compares a column's profile count with the last good scrape. The level
   entries live in their own record (ADR-0039), so the alarm keeps counting
   `capability_profiles` and its basis does not shift; the level records go
   through the retention diff like the other score stores.

**Known limits:**

- The models page lists the current generation only (217 slugs; e.g. no
  `claude-opus-4-*`). Older families keep a single, plain value per column.
- 13 families carry GDPval per level on the models page, 37 on the GDPval
  page; families without per-level rows keep their plain value (fallback 2.4).
- `reasoning` moves little with the level for some families (Opus 5.6: 64.0
  → 69.9) and a lot for others (Sonnet 5.5: 21.3 → 45.2); the values are AA's,
  not smoothed.

**ADRs this plan touches** (read 2026-12-21; ADRs are immutable, §12 —
departures get a new ADR):

- **ADR-0012** (model identity): scores are keyed by slug, and Decision 3
  keeps "score-different twins" as distinct identities. Effort variants are
  the opposite case — ONE model identity whose value depends on a run-time
  setting. That is ADR-0038 (step 0, proposed). Constraints kept: every
  lookup goes
  through `resolveSlug` (strip `@level`, resolve the base slug, then pick the
  level); dedup and the same-provider cluster collapse run on the plain slug
  BEFORE any level lookup, so one model never yields several candidates; an
  explicit `null` on the base slug excludes every level; the token-set
  fallback never sees an `@level` key; the self-heal and the scan-sanity
  counts treat `@level` keys as part of their base slug.
- **ADR-0010** (one group-filter rule set): the level reaches
  `applyGroupFilters` through `GroupFilterLookups`, the mechanism the ADR
  provides; the persist-path departure above goes into ADR-0038; the
  parity test (`test/group-filter-parity.test.ts`) gets level cases.
- **ADR-0023** (cap and quality window; round 2: `score_by`): the window's
  "group's best score", the `max_gdpval` cap and the `score_by` sort use the
  level-resolved value.

**Open decisions (owner):** all decided 2026-12-22.

1. ~~**#255 decision 1 first**~~ — **decided 2026-12-22: approved** (AA
   wins where it has a row, builtins fill gaps); this plan builds on that
   order.
2. **"Reasoning" rows** (36 GDPval rows, 25 models-page records, mostly
   single-variant families) — **decided 2026-12-22: they stay on the plain
   slug.**
3. `/router` shows per-level values — **decided 2026-12-22: yes**, it rides
   along in step (h); the exact form is tuned once it can be seen.
4. **`planning`'s `min_score: 35`** — **decided 2026-12-22: option (a).**
   Level-aware `reasoning` makes this
   absolute floor bite at low levels (Sonnet 5.5 at `low`: 21.3). Options:
   (a) the relative-thresholds plan gives `min_score` a pct form too, and the
   level-aware column reaches the gate only with it (recommendation — same
   rule as `min_gdpval`, one sequencing constraint); (b) `min_score` keeps
   reading the plain (highest-variant) value while the sort is level-aware;
   (c) accept that `planning` at a low level admits fewer models and falls
   through more often.
5. **One step or two for the capability columns?** — **decided 2026-12-22:
   one plan, separate commits (steps a/b vs c), one PR.** Level-aware GDPval
   and level-aware columns share the parser and the lookup.

**Steps (after approval, red-first):**

- (0) ADR-0038 (accepted 2026-12-22,
  [`0038-effort-level-as-scoring-dimension.md`](../adr/0038-effort-level-as-scoring-dimension.md)):
  the effort level is a scoring dimension of one model identity (carve-out
  from ADR-0012 Decision 3) and the persisted group list is
  level-independent (departure from ADR-0010). Owner accepts it before code.
- (a) **Done 2026-12-22.** Shared level parser (red: "High, Default Fallback" → `high`,
  "Daybreak Blue, max" → `max`, `Minimal` → `minimal`, `Non-reasoning` →
  `off`, "Persistent" → none).
- (b) **Done 2026-12-22** — [ADR-0039](../adr/0039-effort-levels-in-separate-stores.md)
  (owner decision: separate record, after the reader audit in research note
  §10). `gdpval_levels` (`slug@level`) from the GDPval page's rows, gaps
  filled from the models page; a score store of the retention diff. Red: the
  extractor returned no `levels` and `SCORE_STORES` lacked the store.
- (c) **Done 2026-12-22.** `capability_levels` (`slug@level`) from the models page; plain
  profiles unchanged; the drift alarm keeps counting the plain profiles (red:
  `claude-sonnet-5-5@low` carries coding 606 and the plain key still 1955;
  the alarm's count does not change when level entries exist).
- (d) **Done 2026-12-22** (the lookups exist; nothing routes on them before
  step e). Review round: `off` is a separate mode — a
  Non-reasoning row (`slug@off`) answers only a lookup at `off`, so a family's
  Reasoning value (the plain key, decision 2) is reached at every level with
  reasoning on; derived-slug level rows rank below the models page and real
  rows; the level stores never hold back the scrape stamp. Level-aware lookup with clamping and the nearest-lower fallback, per
  store (red: `minimal` resolves to the nearest lower measured level; a
  family with variant entries never falls back to its plain key).
- (e) **Not started — waits for the relative-floors plan (PR #258; gates
  merged, open decision 1), ADR-0038 Consequences.** `resolveGroup` / `applyGroupFilters`, the score sort and the
  `score_by` sort take the level — only together with or after the
  relative-floors plan (red: a floor only the max variant passes no longer
  admits the model at `low`; a coding sort at `low` reorders by the `low`
  values).
- (f) **Not started — rides with (e): the level only exists in a decision
  once the decision uses it.** Decision log + pool replay carry the effective level (red: a replay
  without the level no longer matches).
- (g) **Done 2026-12-22.** `SCRAPE_VERSION` 6 — the two level records are new; one re-read (the
  first scrape under a new version uses the immediate-purge retention policy
  when the id map is not degraded).
- (h) **Partly done 2026-12-22** (CHANGELOG, README, `/router levels`; the
  routing docs follow with (e)). Docs (how-routing-works, config-reference, routing-flow), CHANGELOG;
  `/router` shows per-level values (decision 3). Gates (tsc, lint, suite,
  coverage unchanged, build).

**Verified against:** `351af71` (main, after PR #257); the AA GDPval page of
2026-12-21 (10:03, 323 rows, and 20:57, 333 rows); the AA models leaderboard
of 2026-12-21 evening, read with `src/aa-models-page.ts` and the column rules
of `src/capability-columns.ts` (research note §8); pi-ai 1.10.0 dist
(`clampThinkingLevel`, `getSupportedThinkingLevels`, `ThinkingLevelMap`);
models-store.json (510 models, 319 reasoning, 244 with thinkingLevelMap);
`router-config.json` floors, `min_score` and `score_by` per group;
`src/virtual-model.ts` (level pass-through); `src/routing.ts`
(`resolveGroup` and `applyGroupFilters` have no level parameter today;
`resolveGroup` intersects with the persisted `g.models`; `min_score` gate in
`scoreColumnGateFailure`); `src/metrics.ts` `lookupCapability` (plain slug
only); `src/capability-drift.ts` (counts every profile key); ADR-0010,
ADR-0012, ADR-0023, ADR-0034. Not checked: a structured effort field on
another AA endpoint; per-effort cost anywhere; AA's methodology page itself;
whether the models page keeps its `suffix` vocabulary across days (one
snapshot).
