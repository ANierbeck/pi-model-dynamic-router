# Group quality floors relative to the scored pool instead of absolute GDPval numbers

**Status:** in progress — gates implemented 2026-12-22 (ADR-0040 accepted); shipped pct values and the config switch wait for the measurement (open decision 1); direction chosen by the owner
2026-12-21 ("floors that move with the benchmark instead of fixed numbers").
Works together with
[`2026-12-21-effort-aware-benchmark.md`](2026-12-21-effort-aware-benchmark.md)
(which supersedes `2026-11-24-gdpval-effort-variant.md`): this plan must
land before or together with that plan's level-aware gates, and the shipped
pct values are calibrated on its level-aware scores.

Step (0) drafted 2026-12-22: [ADR-0040](../adr/0040-group-floors-relative-to-the-pool.md)
(Accepted 2026-12-22; the gates, `detectGroup`, the `/router` line and the parity pins are implemented).

**Verified against:** `main` @ `d29f01c`, re-checked 2026-12-21 @ `003c90d`
(line numbers unchanged; the pct base is still `refs.map(L.gdp)`, L341;
`resolveGroup` intersects with the persisted `g.models`, L1201; ADR-0010,
ADR-0023, ADR-0034 read;
shipped floors: standard 300, code_complex 1630–1700, design 1600, planning
none); `src/routing.ts` `applyGroupFilters`
(min_gdpval L332, min_gdpval_pct L337–345, max_gdpval L356);
`src/types.ts:69–118` (GroupConfig fields); `router-config.json`
(shipped floors: standard 300, code_complex 1630–1700, design 1600);
`src/commands.ts:1795` (`/router config` shows both forms);
live evidence in `docs/research/2026-11-24-opus-surge-gdpval-variant.md`
(code_complex collapsed from 6 candidates to Opus-only to empty when AA
re-scored the competition; Opus at 45–68 % of daily tokens).

## Problem

Group floors are absolute GDPval numbers calibrated on one snapshot of
AA's scale (2026-10-04, ADR-0023). When the scale moves — a re-scrape, a
new variant labelling, a model family change — the floors do not move
with it: `code_complex` went from 6 candidates (2026-11-12) to 1
(2026-11-21) to 0 (2026-11-24) without anyone touching the config, and
turns silently fell through to `planning`. The relative mechanism exists
but is half-wired:

- `min_gdpval_pct` is an `else if` after `min_gdpval` — setting both
  silently ignores the pct form (`src/routing.ts:337`).
- Its base is the **pre-gate** pool: `refs.map(L.gdp)` over the input list,
  including refs the exclude / non-agent / dedup gates drop later, so
  excluded models inflate the max the threshold is computed against.
- There is **no `max_gdpval_pct`**, so a relative upper bound (the
  `code_complex` "not above the planning tier" intent) still needs an
  absolute number.
- Empty result after gating is fail-closed (`resolveGroup` → null →
  `fallback_groups`), which is right — but it makes absolute floors the
  thing that breaks first.

## Solution

1. Add `max_gdpval_pct` (symmetric to `min_gdpval_pct`, same pool rule).
2. Make the pct gates independent of the absolute ones: absolute floor
   AND pct floor AND absolute cap AND pct cap may all apply; a ref must
   pass each configured gate. (Behaviour change: today absolute wins by
   `else if`. Shipped config uses only one form per gate, so no shipped
   behaviour changes except where both were set.)
3. Compute the pct base over the pool **after every gate that decides
   eligibility** — exclude, non-agent, dedup, auth, budget, cost,
   context-window and score-column eligibility — and before the quality
   gates. Today the base is the pre-gate input list, so an excluded
   high scorer inflates the floor for the models the user can actually
   choose. The pct gate and its base use the group's ranking column
   (`score_by`, default `gdpval`): a `score_by: 'coding'` group's floor is
   a coding-score band, not a GDPval band. *(Refined in ADR-0040
   Decision 2: `min_gdpval_pct` and `max_gdpval_pct` keep reading GDPval, as
   their names say; the `score_by` band is the new `min_score_pct`.)* With the effort plan, the base
   and the gate use the turn's level-aware scores (each candidate at its
   effective level), so the band is "the best x % of what runs at this
   level" — a low thinking level does not empty a group by itself.
   `min_score`, the absolute floor on the `score_by` column (`planning`
   ships 35 on `reasoning`), gets a pct form the same way (owner decision
   2026-12-22). Once the effort plan makes that column level-aware, an
   absolute `min_score` would bite at low levels, so the level-aware column
   reaches the gate only together with this pct form — see
   [`2026-12-21-effort-aware-benchmark.md`](2026-12-21-effort-aware-benchmark.md),
   open decision 4.
4. Guard small pools: if fewer than N scored refs remain (N = 3,
   constant), skip the pct gates and keep the absolute ones only.
   Guard a non-positive base: AA Elo can be negative (27 of 323 rows on
   2026-12-21), and `pct × max` of a negative max lies ABOVE the max, so
   the gate would admit nobody. With a base ≤ 0 the pct gates are skipped
   like a small pool.
   The base is computed after the absolute cap (`max_gdpval`, ADR-0023: "hard
   upper tier boundary"): a model the group may never route to must not set
   its floor.
5. Switch the shipped `router-config.json` group floors to pct form
   (derived, no model names, §9-safe), calibrated on variant-aware scores
   in the group's `score_by` column: e.g. `code_complex` = top band of the
   coding column. Absolute values stay valid for the user layer and as
   fallback.
6. Keep the absolute-form readers working: `detectGroup` and the
   automatic fallback-quality ordering (`src/routing.ts:1386–1405`) read
   only `min_gdpval` today; they must treat a pct floor as a floor (derive
   an effective absolute floor from the pct base, or rank pct-floored
   groups by their pct value). Users otherwise see wrong group labels and
   fallback ordering.
7. `/router config` prints both forms and which one is active.
8. **The persisted group list does not apply the pct gates.** Live
   resolution intersects with it (`resolveGroup`, `src/routing.ts:1201`),
   and the pct base depends on the live pool and the turn's level — a pct
   gate applied at scan time would drop models a later turn's floor admits.
   The persist path keeps the eligibility and absolute gates; the pct gates
   run live only (and in the display path). Departure from ADR-0010's
   "persist, live and display agree by construction" → new ADR (step 0).

**ADRs this plan touches** (read 2026-12-21; ADRs are immutable, §12):

- **ADR-0023** decided the cap as an absolute number and accepted the
  retuning cost explicitly: "Cap values are landscape-tuned … new top-tier
  models may require retuning the cap, unlike the window, which adapts
  automatically. This trade-off was accepted for determinism." Relative
  floors and `max_gdpval_pct` reverse that trade-off → new ADR (step 0).
  The quality window stays as decided (only `method: best` groups, on the
  already-gated pool).
- **ADR-0010**: the gates stay in `applyGroupFilters` only (never a second
  implementation in the persist path); the persist exception in solution 8
  goes into the new ADR; the parity test gets pct cases.
- **ADR-0034**: group keys are outside the generated key table
  (`src/config-keys.ts` → `docs/config-reference.md`) and are documented by
  hand in `docs/config-override.md` — `max_gdpval_pct` and the precedence
  rules go there.

## Open decisions

1. **The pct values per shipped group** — needs a measurement over the
   current scan cache (how many models sit in each band). Owner picks
   after seeing the distribution; placeholder: standard ≥ 40 % of pool
   max, code_complex top 15–25 %, design top 25 %, planning top 10 %.
2. **Upper bound for the top group:** `planning` has no cap today;
   should it get `max_gdpval_pct: 100` (i.e. none) explicitly, or stay
   uncapped by omission?
3. **Interaction with `best_quality_window`:** unchanged (it operates on
   scores within the already-gated pool).
4. **User configs that set absolute floors** (like today's
   `code_complex` in `router-config.user.json`): keep working unchanged;
   document the precedence in `docs/config-override.md` (ADR-0034: group
   keys are hand-documented there; `docs/config-reference.md` is generated
   from the key table).
5. **Timing:** 2.0.0 has shipped (the package is at 2.0.2). Ranking
   changes for every install, so a minor release with a CHANGELOG note;
   owner decides the version (§1).

## Steps

- [x] (0) Proposed ADR (drafted 2026-12-22, ADR-0040; awaits acceptance): group floors and caps relative to the scored pool
      (reverses ADR-0023's absolute-cap trade-off) and the persisted list
      without pct gates (departure from ADR-0010). Owner accepts it before
      code.
- [ ] `max_gdpval_pct` gate + independent-gate refactor in
      `applyGroupFilters`, red-first tests (both forms set, small pool,
      non-positive base, pct base after ALL eligibility gates, pct gate on
      the `score_by` column).
- [ ] `detectGroup` / fallback-ordering helpers handle pct floors.
- [ ] Measurement of the band distribution over the current cache →
      `docs/research/` note; owner picks the shipped pct values.
- [ ] Shipped config switch + `/router config` output.
- [ ] Docs + CHANGELOG + AGENTS §4 count; migration note for user-layer
      absolute floors.
