# Briefcase column versus GDPval-AA: can one stand in for the other?

Measurement behind
[`docs/plans/2026-12-21-score-sources-for-new-models.md`](../plans/2026-12-21-score-sources-for-new-models.md)
(S1) and [ADR-0041](../adr/0041-estimate-gdpval-from-the-briefcase-column.md).
Measured 2026-12-22 offline on a copy of `dist/.cache/scan-cache.json`
(SCRAPE_VERSION 6: 280 `gdpval_scores`, 110 `capability_profiles`) on `main`
at `6f8e23d`.

## Question

Mistral 5 Flash and Nano are served by Pi but AA has no GDPval-AA row for them,
so they sit in no quality group. AA's models page does carry capability columns
for them (Briefcase 1672.7 / 1590.2, already scraped by the router). How well
does the Briefcase column predict the GDPval Elo on the models that have both?

## Result

| Column | Pairs with a positive GDPval | Pearson | Spearman |
|---|---|---|---|
| `briefcase` | 77 | 0.975 | 0.970 |
| `coding` | 52 | 0.767 | 0.909 |
| `reasoning` | 23 | 0.705 | 0.761 |

Briefcase is the only column that tracks GDPval (both are AA Elo scales from
the same family of tasks). Line fitted on the 77 pairs:

| Fit | Intercept | Slope | Leave-one-out error: median / p75 / p90 / max |
|---|---|---|---|
| least squares | 188.0 | 0.936 | 61 / 91 / 131 / 693 |
| Theil-Sen (median of pairwise slopes) | 187.3 | 0.946 | 54 / 89 / 126 / 694 |

The 693-Elo worst case is one pair (`gpt-5-5-instant-06-26`, GDPval 521 against
Briefcase 1085); with least squares that single pair also tilts the whole line,
which is why the router uses Theil-Sen. Among the 25 pairs with Briefcase above
1300, GDPval exceeds Briefcase by 103 on average (sd 73).

## Estimates this gives (Theil-Sen)

| Model | Briefcase | Estimated GDPval |
|---|---|---|
| `mistral-5-0-flash` | 1672.7 | 1770 |
| `mistral-5-0-nano` | 1590.2 | 1692 |
| `mistral-large-4` | 1343.4 | 1458 (a measured row, 1434, exists and wins) |

Typical error is about 55 Elo, one in ten estimates is off by more than 125.

## What was not measured

- The Intelligence Index of the leaderboard payload (plan step S1 asked for its
  correlation). It is not needed: the Briefcase column is the same payload's
  Elo scale and the router already stores it, so a second store and a second
  extractor add nothing the estimate can use.
- Whether the estimate over- or under-states a model that AA later benchmarks
  on GDPval-AA. The estimate is dropped the moment a measured row exists.
