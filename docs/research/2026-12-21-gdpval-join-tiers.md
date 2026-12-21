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
- n = 9 ids, one run: an existence proof, not a precision figure. The wiring
  test (J3) must pin the validation (answers outside the known row names are
  discarded) rather than trust the model.

## 4. Decision input for the owner

Decision 3 of the identity-join plan (wire the LLM tier only if it adds
something): **it does** — 3 of 3 real matches found, 0 false positives on 6
traps. Recommendation: wire it (J3) on the raw store, with the matcher's
existing validation; Laya stays out.
