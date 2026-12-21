# The router's quality measure ignores the effort level the routing runs at

**Status:** proposed (2026-12-21); owner direction the same day ("the effort
variants must be included; the thresholds must be adapted to the benchmark
reality"). Sequences AFTER
[`2026-12-21-builtin-scores-vs-current-aa.md`](2026-12-21-builtin-scores-vs-current-aa.md)
(PR #255, decision 1 open): its merge-order change is the precondition —
this plan adds the effort dimension on top of it. Measurements:
[`docs/research/2026-12-21-effort-variant-coverage.md`](../research/2026-12-21-effort-variant-coverage.md).

**Problem:** The router scores every model with ONE Elo — the highest effort
variant — although the benchmark publishes per-effort rows and the routing
itself runs at a selectable thinking level. Of the 323 AA rows (2026-12-21),
43 families carry 2-5 effort variants with a median spread of 285 and a max
of 652 Elo; the extractor discards the lower variants (`shadowed`), the score
keys carry no effort, and the group decision (`min_gdpval` floors, score
sort) never sees the request's level. So `claude-sonnet-5-5` at `low` is
credited 1838 although the measured value is 1185, and it crosses the
`design` floor (1600) only on paper. The floors themselves (trivial 0,
standard 300, design 1600, code_complex 1630) were calibrated against values
that no longer exist in the store (hand-set builtins and the old
extractor's Low-variant bug). One problem: the measure the router ranks and
gates with is neither the benchmark's nor the configuration the request
actually runs at.

**Solution (proposal):**

1. **Store every effort variant.** The scrape adds keys `slug@level` next to
   the plain `slug` key, which keeps today's meaning (highest variant) — no
   existing reader is forced to change. Level mapping from the displayName
   token: low/medium/high/xhigh/max as named; "Non-reasoning" → `off`;
   "Reasoning" and pure decorations (dates, Beta, "Based on …") stay on the
   plain slug.
2. **Effort-aware lookup with per-model clamping.** The effective level of a
   candidate is pi-ai's `clampThinkingLevel(model, requested)` (verified in
   pi 1.10.0: unsupported levels clamp up first, then down). Score
   resolution: `slug@level` → fallback plain `slug` → builtin (the #255
   order) → unscored.
3. **The group decision sees the level.** `resolveGroup` /
   `applyGroupFilters` and the score sort receive the turn's thinking level
   and use the level-specific score; the decision log and the pool replay
   record the effective level so a decision stays reproducible.
4. **Floors recalibrated on the current measure.** First a measurement
   (which Pi-known models cross which floor at which level), then a config
   change with the new values as an owner decision with that data in hand —
   its own commit.
5. **Cost stays per model.** The AA payloads carry no per-effort cost (the
   models payload has cost/time per task only for the default variant);
   recorded in the research note §5. Effort remains a quality lever.

**Open decisions (owner):**

1. **#255 decision 1 first** (AA wins where it has a row, builtins fill
   gaps) — this plan builds on that order. Recommendation: approve.
2. **Floors and ranking at the requested level** (as in solution 3), with
   the plain-score fallback when a model has no row for the clamped level?
   Recommendation: yes; the alternative (floors against the highest variant,
   today's behavior) keeps the 652-point error.
3. **New floor values** — decided after the measurement step (a), with the
   crossing table in `docs/research/`.
4. **"Reasoning" rows** (36, mostly single-variant families): keep them on
   the plain slug (recommendation) or map them to a level?
5. Cosmetic: does `/router` show per-level scores? Optional, can ride along.

**Steps (after approval, red-first):**

- (a) Measurement: per-level floor-crossing table for the Pi-known models →
  `docs/research/` (informs decision 3; no code).
- (b) Extractor: store `slug@level` keys (red: a lookup at a level returns
  that variant's Elo, not the family's highest).
- (c) Clamp-aware lookup; `resolveGroup`/`applyGroupFilters` and the sort
  take the level (red: a floor only the max variant passes no longer admits
  the model at `low`).
- (d) Decision log + pool replay carry the effective level (red: a replay
  without the level no longer matches).
- (e) `SCRAPE_VERSION` 6 — the store grows `@level` keys; one re-read.
- (f) Floor values config change (own commit, owner decision per 3).
- (g) CHANGELOG; gates (tsc, lint, suite, coverage unchanged, build).

**Verified against:** `003c90d` (main); the AA pages of 2026-12-21; pi-ai
1.10.0 dist (`clampThinkingLevel`, `getSupportedThinkingLevels`,
`ThinkingLevelMap`); models-store.json (510 models, 319 reasoning, 244 with
thinkingLevelMap); `router-config.json` floors; `src/virtual-model.ts`
(level pass-through); `src/routing.ts` (`resolveGroup` has no level
parameter today). Not checked: a structured effort field on another AA
endpoint; per-effort cost anywhere; AA's methodology page itself.
