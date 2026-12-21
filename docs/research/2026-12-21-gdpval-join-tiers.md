# GDPval join tiers — what each identity source gets right (step J0)

Measured 2026-12-21 for
[`docs/plans/2026-12-21-gdpval-identity-join.md`](../plans/2026-12-21-gdpval-identity-join.md).
Input: the 323 Format B rows of the GDPval-AA page of the same day (27 with a
negative Elo), the leaderboard page's id → `release.slug` map (142 ids), and
the restored score store (Nov-22 backup merged with the live cache) as the
reference. The scripts were throwaway probes; the numbers below are the
result. Nothing here called the AA API.

## 1. Tiers against the reference

A row is **confirmed** when the slug a tier assigns exists in the reference
and its stored Elo is within max(40, 10 %) of the row's Elo; **contradicted**
when the slug exists but the Elo differs more; **unknown** when the slug is
not in the reference (cannot be judged).

| tier                         | covers | confirmed | contradicted | unknown |
| ---------------------------- | -----: | --------: | -----------: | ------: |
| page exact name (today)      |     27 |        21 |            6 |       0 |
| page label key               |     70 |        43 |           27 |       0 |
| id → slug (leaderboard page) |    142 |        99 |           28 |      15 |
| derived from the name        |    323 |       217 |           72 |      34 |

Most "contradicted" are **variants**: AA lists several effort levels per
model ("Max", "High", "Low", "Non-reasoning") that all map to one slug, and
the store keeps one value per slug. Judged variant-aware (only the
highest-Elo row of a slug is its owner, as the store does):

| tier (cascade order) | owned slugs | confirmed | contradicted | unknown |
| -------------------- | ----------: | --------: | -----------: | ------: |
| page exact name      |          27 |        21 |            6 |       0 |
| id map               |          84 |        67 |            3 |      13 |
| derived              |         102 |        76 |           10 |      14 |

Overall 213 slugs; of the 183 that can be judged **164 agree (90 %)**. The
19 disagreements are not join errors for the most part: the reference holds
an older, lower value for a model AA has since re-benchmarked (GPT-6.x,
Claude 5.5 rows; the Nov-22 backup predates them), which is exactly the
point of re-reading the page.

## 2. What follows for the plan

- **Today's join covers 70 of 323 rows.** The id map adds 123 of the rest,
  derived names 158 more: the cascade leaves **no row without a slug**.
- **The id map is the better tier**: 67 of 70 judgeable owners agree (96 %),
  against 76 of 86 (88 %) for derived names. Order exact → id → label →
  derived stands; derived stays fill-if-absent.
- **Signed Elo matters**: 27 rows are negative (small and old models); most of the
  34 `unknown` derived rows are of that kind (`gpt-4`, `llama-3-1-instruct-8b`,
  `qwen3-8b`). They are worth keeping, not dropping — they are the rows the
  retention diff must not age out as "gone".
- **Derived slugs AA does not use** appear (`qwen3-8-27b` for "Qwen3.8 27B",
  `claude-4-5-sonnet`): a dotted version read as a minor number. They are the
  reason the raw store keeps `via: "derived"` rows separate.

## 3. LLM tier — the existing matcher on the models Pi lists without a score

13 of the 32 non-OpenRouter Pi models have no GDPval score today. One
batched call, the prompt of `src/model-matcher.ts`'s shape (9 ids, all 323
row names, "null unless the row is the same model"), answered by the
router's own cheap classifier-chain model (claude-haiku-5-5 that day):

| Pi id                                      | answer             | right? |
| ------------------------------------------ | ------------------ | ------ |
| `mistral/ministral-14b-2512`               | Ministral 3 14B    | yes    |
| `mistral/ministral-3b-2512`                | Ministral 3 3B     | yes    |
| `mistral/mistral-large-2512`               | Mistral Large 3    | yes    |
| `mistral/ministral-8b-latest`              | null               | missed |
| `mistral/mistral-large-latest`             | null               | missed |
| `mistral/voxtral-small-2507` (audio model) | null               | yes    |
| `mistral-bridge/mistral-5-0-flash`         | null               | yes    |
| `mistral-bridge/mistral-5-0-nano`          | null               | yes    |
| `mistral-bridge/mistral-vibe-cli-latest`   | null               | yes    |

Findings:

- **It adds something pattern matching does not**: three real matches where a
  token overlap is only a guess (0.67 each, and the best overlap for the audio
  model `voxtral` was an unrelated 0.33). Without the
  raw rows it never sees them: the cache has no entry for those names.
- **It does not invent**: all four ids with no AA row (the two Mistral 5
  models, the audio model, the CLI alias) got `null`.
- **It misses `-latest` aliases**, which a deterministic rule handles
  better (an alias resolves to the dated id Pi lists next to it); that is a
  separate, small step, not an LLM job.
- n = 9 ids, one run: an existence proof, not a precision figure. (A wiring
  test, step J3, would have had to pin the validation; J3 was dropped, see §4.)

## 4. After J1: the matcher already sees the derived rows — the gap is elsewhere

Measured on the replayed scrape (the store after the first J1 scan holds 492
slugs, among them the derived `ministral-3-14b`, `ministral-3-8b`,
`ministral-3-3b`, `mistral-large-3`):

- The 13 unscored non-OpenRouter Pi models stay 13: the derived slugs do not
  change a single `lookupGdp` result, because the Pi ids (`ministral-14b-2512`)
  do not token-match AA's slugs (`ministral-3-14b`).
- The LLM matcher gets the derived slugs anyway — they are keys of
  `gdpval_scores`, which is its candidate pool — so reading the raw store adds
  nothing but the display label (`slugToLabel` already yields the same text).
  **Step J3 is redundant and is dropped.**
- What starves the matcher is the candidate pre-filter. For
  `mistral/ministral-14b-2512` `candidateSlugs` returns `[]`: its rule 2
  (the first number must match) compares `[14, 2512]` with `[3, 14]` and
  vetoes `ministral-3-14b`, so the LLM is never asked. The router log says
  the same ("LLM matcher could not match ... ministral-14b-2512, ...",
  2026-11-24 and again 2026-12-21). The J0 test above succeeded because it
  showed the model all 323 names, not the top-5 candidates.
- 8 of the 13 have an AA row (3 dated Ministral ids, `mistral-large-2512` and
  the four `-latest` aliases of them) — **but all 8 are excluded on purpose** by
  explicit `null` entries in `model-map.yaml` / `shouldExclude`, and their
  scores (39–430) lie below the group floors; see the withdrawn plan; 5 are not on AA at all (`voxtral-small`
  x2, `mistral-5-0-flash`, `mistral-5-0-nano`, `mistral-vibe-cli-latest`).

That was written up as its own plan,
[`2026-12-21-unscored-pi-models.md`](../plans/2026-12-21-unscored-pi-models.md),
and withdrawn the same day after the map check above showed no benefit.

## 5. Decision input for the owner (decision 3 of the identity-join plan)

The LLM tier is worth having (3 of 3, no false positive), but not through the
raw store: it would need the candidate pool widened. That has no effect on the
models measured here (see §4), so it is not pursued.

## 6. Before/after for the models Pi already scores (review finding, 2026-12-21)

The code review asked for direct evidence that the larger score store does
not make a currently scored model worse. Replay: the restored store
(`dist/.cache/scan-cache.json`) plus (a) the rows the OLD extractor reads from
the real 2026-12-21 page (46) versus (b) the rows of the new join (278), then
`resolveSlug` + `lookupGdp` for 529 refs (the Pi registry's
`models-store.json` plus the cache's available models).

- **295 unchanged, 10 newly scored, 0 lost, 224 rescored.** The rescoring is
  mostly fresher values: the old extractor refreshes only 46 rows, so the rest
  of the store is still the backup of 2026-11-22 (e.g. `claude-sonnet-5-5`
  1185 → 1838, `claude-haiku-5-5` 1133 → 1629). That is the point of the fix.
- **17 refs resolve to a different slug.** Most are better matches:
  `qwen/qwen3-14b` and `qwen3-vl-8b-instruct` no longer inherit the wrong
  `qwen3-8-27b` (1081) but get their own rows (−14.8 / −38.7);
  `gpt-6.2/6.3-astra` resolve to `gpt-6-2-astra`; `inkling-2-mini` gets its
  own row instead of `inkling`. New real rows now exist for models that had no
  score (`llama-4-maverick/scout`, `gpt-4o`, `lfm2-5-2-6b`), all with negative
  or near-zero Elo — correctly ranked last.
- **2 refs go from positive to negative:** `qwen/qwen3-14b` and
  `qwen3-vl-8b-instruct` (the wrong 1081 of `qwen3-8-27b` → their own real rows
  −14.8 / −38.7). `mistral-small-3.1/3.2` and `mistral-small-latest` do
  **not** change in production: AA's current value is negative (3.2: −185.35,
  3.1: 386.6), but `gdpval_builtin` pins them at 478 / 421 and builtins win
  over scraped values in `setCache`. (The first version of this section said
  five refs, including the Mistral Smalls; that replay called `setGdpval`
  after `setCache`, which wiped the builtins — the order the scan does NOT
  use. Corrected the same day.) The builtins date from 2026-06 and are
  possibly on an older AA scale; AA anchors the v2.1 scale on one reference
  model, so values are not comparable across versions.
- Not checked: the effect on each group's final ranking, only on the score and
  slug of each ref.
