# ADR-0041: A model without a GDPval row gets an estimate from its Briefcase column

## Status

Accepted (2026-12-22, owner: "ja mergen"). Plan:
[`docs/plans/2026-12-21-score-sources-for-new-models.md`](../plans/2026-12-21-score-sources-for-new-models.md),
decision 2 (option B). Measurement:
[`docs/research/2026-12-22-briefcase-gdpval-fit.md`](../research/2026-12-22-briefcase-gdpval-fit.md).

## Context

Floors, caps and ranking read GDPval (ADR-0023); a model with no GDPval row
fails every floor and takes part in no quality group. AA has not benchmarked
some models Pi serves on GDPval-AA (Mistral 5 Flash and Nano), yet rates them
on its models page, whose Briefcase column the router already stores in
`capability_profiles`. On the 77 slugs with both values the two correlate at
Spearman 0.970.

## Options Considered

1. **Leave unrated models out of the gated groups.** Status quo. A new model
   waits for AA, possibly for weeks.
2. **Let the owner pin a score per model** (`gdpval_builtin`). Works, but it is
   a manual list the owner maintains and the shipped config may not name models
   (AGENTS.md §9).
3. **Estimate GDPval from a column AA does publish.** Chosen.

## Decision

- `lookupGdp` returns, for a model with no measured GDPval, the Briefcase value
  put through a line fitted on the slugs that have both (Theil-Sen, so one
  mismatched pair does not tilt it). A measured value, including a manual
  `gdpval_builtin` entry, always wins.
- The fit is trusted only on at least 20 pairs and a Spearman correlation of at
  least 0.9; otherwise there is no estimate (the previous behaviour).
- At an effort level the estimate reads the Briefcase value of that level
  (ADR-0038).
- An estimate is never shown as measured: `lookupGdpMeasured` and
  `isGdpEstimated` keep the distinction, `/router` prints `~score` and a Scan
  line names the fit and the number of estimated models.
- The model identity resolves against the capability-profile keys as a last
  stage when no GDPval key matches, so a model that exists only on the models
  page can be found.
- Scan-time callers that ask "does AA rate this model?" (LLM slug matching, the
  Ollama estimate guard) read the measured value, so an estimate never blocks
  them.

## Consequences

- Mistral 5 Flash (about 1770) and Nano (about 1690) enter the groups their
  estimate qualifies for. Typical error is about 55 Elo, one estimate in ten is
  off by more than 125; a model near a floor can be admitted or kept out wrongly.
- When AA publishes the GDPval row the estimate disappears with no action.
- The Intelligence Index of the leaderboard payload is not read; a second store
  would add nothing the estimate uses.
- Persisted group lists keep an estimated model until the next scan like any
  other; nothing about the 30-day cache changes.
