# ADR-0040: Group floors and caps can be relative to the scored pool

## Status

Proposed (2026-12-22). Becomes Accepted only when the owner says so. Plan:
[`docs/plans/2026-11-24-relative-group-thresholds.md`](../plans/2026-11-24-relative-group-thresholds.md).
Reverses one trade-off of ADR-0023 (absolute cap) and departs from one
property of ADR-0010 (persist, live and display agree by construction);
neither ADR is edited (§12).

## Context

A group's quality floor and cap are absolute GDPval numbers calibrated on
one snapshot of AA's scale (ADR-0023). When the scale moves — a re-scrape, a
new variant labelling, a new top model — the numbers stay: `code_complex`
went from 6 candidates (2026-11-12) to 1 (2026-11-21) to 0 (2026-11-24)
without a config change, and turns fell through to `planning`
([`docs/research/2026-11-24-opus-surge-gdpval-variant.md`](../research/2026-11-24-opus-surge-gdpval-variant.md)).
ADR-0023 knew this and accepted it: "Cap values are landscape-tuned … new
top-tier models may require retuning the cap … This trade-off was accepted
for determinism."

A relative form half exists: `min_gdpval_pct` (percentage of the best GDPval
in the pool). Today it is an `else if` behind `min_gdpval` (setting both
silently ignores the pct form), its base is the **input list before** the
exclude, non-agent and dedup gates (an excluded high scorer inflates the
floor of the models the user can choose), it has no cap counterpart, and
`min_score` (the floor on the `score_by` column, `planning` ships 35) has no
relative form. The effort plan
([`docs/plans/2026-12-21-effort-aware-benchmark.md`](../plans/2026-12-21-effort-aware-benchmark.md),
decision 4) needs one: a level-aware `reasoning` column reaches an absolute
`min_score` only together with a pct form.

## Options Considered

1. **Keep absolute floors, retune by hand.** What ADR-0023 chose. Rejected:
   the retuning is exactly what did not happen during the collapse, and every
   new scale change needs the owner.
2. **All pct keys read the group's `score_by` column** (the plan's first
   wording). Rejected: `min_gdpval_pct` and `max_gdpval_pct` name GDPval, the
   shipped bands (`code_complex` 1630–1700) are GDPval bands although the
   group ranks on `coding`, and `metrics.ts` states that floors and caps stay
   on GDPval whatever `score_by` says. A key that silently reads another
   column than its name is a trap.
3. **Each pct key reads the column of its absolute twin** (chosen).
4. **A rank rule ("top k models").** Rejected: it ignores how far apart the
   scores are; a floor at 85 % of the best means the same thing for a pool
   of four and a pool of forty.

## Decision

1. **Gates are independent.** The absolute floor, the pct floor, the
   absolute cap and the pct cap may all be set; a model must pass every
   configured one. Today the pct floor is skipped when `min_gdpval` is set.
   No shipped group sets both, so no shipped behaviour changes.
2. **New keys: `max_gdpval_pct` and `min_score_pct`.** Each pct key reads the
   column of its absolute twin: `min_gdpval_pct` / `max_gdpval_pct` the
   GDPval column, `min_score_pct` the group's `score_by` column (the way
   `min_score` already does). A percentage of the pool's best value in that
   column.
3. **The base is the eligible pool.** The pct gates compute their base — the
   best value in the column — over the refs that survive every gate that
   decides *eligibility*: `exclude_providers`, `exclude_models`, dedup,
   non-agent, `require_score_column`, `max_cost`, `max_cost_per_m`,
   `min_context_length`, and the **absolute caps** (`max_gdpval`: a model the
   group may never route to must not set its floor). The base never includes
   a floor, absolute or relative, so no gate depends on another floor's
   outcome and the result does not depend on gate order. Only refs with a
   value in the column count.
4. **Small pools and non-positive bases stand down.** With fewer than 3
   scored refs in the base, or a best value ≤ 0 (AA Elo can be negative: 27
   of 323 rows on 2026-12-21, and `pct × max` of a negative max lies above
   the max), the pct gates admit everything; the absolute gates still apply.
   A configured pct gate otherwise keeps the strict null-fails rule of its
   absolute twin: a model without a value fails.
5. **The persisted group list applies no pct gate.** Live resolution
   intersects with the persisted list (`resolveGroup`), and the base
   depends on the live pool (and, with the effort plan, on the turn's
   level). A pct gate applied at scan time would drop models that a later
   turn's floor admits. The persist path keeps the eligibility and absolute
   gates; the pct gates run in the live and display paths only. The one rule
   set stays in `applyGroupFilters` (ADR-0010): a parameter says whether the
   pct gates run, and the parity test pins both settings.
6. **A pct floor is a floor for the readers of absolute floors.**
   `detectGroup` and the automatic fallback ordering read `min_gdpval` only.
   A group with a pct floor is ordered and matched by the absolute floor it
   resolves to on its own live pool; with a small pool (Decision 4) it counts
   as having none.
7. **The shipped values are not decided here.** Switching `router-config.json`
   to pct form, and the numbers, follow a measurement over the current scan
   cache that the owner reads first (plan open decision 1). User-layer
   absolute floors keep working unchanged; the precedence goes into
   `docs/config-override.md` (ADR-0034).

## Consequences

- Floors follow the benchmark: a new top model raises every pct floor, a
  re-scored competition moves them together. That is the point; ADR-0023's
  determinism is traded for it. A cap in pct form moves too, so "never above
  the planning tier" must be said in percent of a pool that contains that
  tier.
- Gate order stops mattering for the pct base, but the drop attribution
  (`onDrop`) changes for models failing several gates; tests that pin a
  drop reason are adjusted.
- Ranking changes for every install that uses pct keys (the shipped config
  only after the owner picks values): a minor release with a CHANGELOG note
  (§1: the owner decides the version).
- Sequencing: this lands before the effort plan's step (e). The base and the
  gates then take each candidate's level-aware value; nothing here depends
  on that.

## Rejected details

- **Pct gates on the persisted list with a live re-check.** Two sources for
  one rule; the persist path would need the pool of every future turn.
- **Fail-closed on a small pool** (admit nobody). A group that empties
  because three models are installed is the failure this ADR exists to
  remove; the absolute gates and the fallback cascade stay the safety net.
