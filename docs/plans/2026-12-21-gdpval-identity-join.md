# The GDPval scrape drops most leaderboard rows

**Status:** proposed (2026-12-21) — root cause found the same day; design
needs the owner's approval. Related: the store no longer loses data when this
happens ([`2026-12-21-score-store-retention.md`](2026-12-21-score-store-retention.md),
approved); models AA has not benchmarked on GDPval at all are a different
problem ([`2026-12-21-score-sources-for-new-models.md`](2026-12-21-score-sources-for-new-models.md)).

**Problem:** The GDPval-AA page still embeds the complete leaderboard — 323
Format B rows with AA's model `id`, display name, creator and Elo, 14 of them
Mistral — but `extractGdpvalScores` keeps only 46 keys from it. A Format B row
has no slug; the extractor joins it through the page's `"slug","name"` pairs,
and AA now embeds only 81 of those (the chart selection). 226 rows find no
pair and are **dropped silently**; another 27 are dropped because the row
regex reads the Elo as `[0-9.]+` and so never matches a negative Elo. Together
with the store's replace semantics this was the 2026-12-21 wipe
(`gdpval_scores` 337 → 80). `extractGdpvalProvenance` uses the same join and
loses the same rows. Measurements: [`docs/research/2026-12-21-aa-score-sources.md`](../research/2026-12-21-aa-score-sources.md) §2.

**Solution:** Join on AA's stable `id`, not on a display-name lookup that
depends on what the page happens to embed.

1. **Read the id.** The Format B regex captures `id` and accepts a signed Elo.
2. **id → slug map, in this order:** (a) the page's own pairs (as today);
   (b) an `id → release.slug` map from AA's leaderboard page
   (`/leaderboards/models`, 142 of the 323 ids today), fetched in the same
   scan — or from the Free API when a key is configured (decision 2 of the
   sources plan); (c) a derived slug from the display name (drop the
   parenthetical, `.` → `-`, other non-alphanumerics → `-`), which equals AA's
   slug on 130 of 142 verifiable rows. A derived slug is written fill-if-absent
   only and never overwrites a key a real slug owns — the same write
   discipline as today's label keys (Task-0 identity audit).
3. **Variants.** Rows arrive in descending Elo; the first row that claims a
   slug owns it (the highest variant), as Format B does today.
4. **No silent drop.** The scan logs how many rows were read, joined (per
   step), derived and dropped:
   `[scan] GDPval rows 323: 70 page, 72 id-map, 160 derived, 21 dropped`.
   The retention plan's shrink guard sees the result, so a future drift is
   both logged and harmless.
5. **Negative Elo** rows are kept as values (they rank last; `min_gdpval`
   floors already exclude them).
6. `SCRAPE_VERSION` 4 → 5, so every install re-scrapes once with the fixed
   join (the retention diff keeps rows the new join still misses).

Red-first tests, from a fixture trimmed from the real 2026-12-21 page (a
Mistral row without a page pair, a negative-Elo row, a multi-variant family, a
renamed family): each row lands under the expected slug; a derived slug never
overwrites a real one; the drop count is logged. Provenance gets the same
join. Files: `src/scan-runner.ts` (both extractors, the leaderboard fetch,
the log line), `test/aa-gdpval-scrape.test.ts`, a fixture under `test/`,
`CHANGELOG.md`.

**Open decisions (owner):**

1. **Second fetch per scan.** Step 2b adds one request to AA's leaderboard
   page per forced scan (today: one request). Recommendation: yes — it is the
   same site, the same cadence, and the page the sources plan reads anyway.
2. **Derived slugs at all?** They recover most rows but are names, not
   identifiers; 12 of 142 verifiable rows would get a slug AA does not use
   (the model then resolves through `model-map.yaml` or not at all, as today).
   Recommendation: yes, fill-if-absent only.

**Verified against:** `main` at `1bc5f80` and the GDPval-AA and leaderboard
pages fetched 2026-12-21, run through the real `extractGdpvalScores`
(`/tmp` probe, not committed). **Not verified:** when AA shrank the embedded
pairs (no page history; the store went 454 → 337 before 2026-12-21, which
suggests earlier partial scrapes); whether AA's ids are stable across their
own redesigns (AA's API docs say so).
