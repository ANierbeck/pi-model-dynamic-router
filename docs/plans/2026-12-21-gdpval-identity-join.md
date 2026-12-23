# The GDPval scrape drops most leaderboard rows

**Status:** in progress (2026-12-21): J0, J1, J2 and J4 done, J3 dropped,
review round fixed (`test/identity-join-review.test.ts`); PR #253 merged as
`003c90d`; open: the live check after the next scan. Approved by the owner, with two additions of the
same day: the rows the scrape cannot join are kept as a raw store (step 7),
and a cheap or free model as a fallback is to be evaluated, not assumed
(step 8, decision 3). Related: the store no longer loses data when this
happens ([`2026-12-21-score-store-retention.md`](2026-12-21-score-store-retention.md),
approved); models AA has not benchmarked on GDPval at all are a different
problem ([`2026-12-21-score-sources-for-new-models.md`](2026-12-21-score-sources-for-new-models.md),
approved).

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

7. **Raw store for what is not authoritative (owner, 2026-12-21).** Every
   row the scrape reads whose slug did not come from the page's own pairs or
   the id map — derived, guessed or not joined at all — is stored as read,
   keyed by AA's `id`, in a fourth score store `gdpval_unjoined`:
   `{displayName, creator, elo, confidenceInterval, releaseDate, via:
   "derived" | "none", slug?}`. It goes through the retention diff like the
   other stores. Purpose: a wrong or missing join can be debugged and
   corrected offline from the real rows instead of from a log line (the
   matcher was to read it too, step 8; that was dropped, see J3 below). It
   never gates routing. Known limit: raw rows of an earlier scrape stay
   until a payload with a comparable raw count ages them (a shrunken or empty
   delivery freezes the store, like any partial scrape) — it is bounded by
   the 323 leaderboard rows and debug-only.
8. **Beyond pattern matching (evaluate first, then decide).** The router
   already has an LLM matcher for the other direction — a Pi model id to a
   GDPval entry (`src/model-matcher.ts`, one batched call per scan, answers
   validated against the known slugs and `isPlausibleMatch`, run on the
   router's own cheap/free classifier chain, so no model is named in code).
   The raw store lets that matcher also see the unjoined rows
   (`label` = displayName, `slug` = derived slug), which is where a name
   pattern fails (`magistral-small-2509` in Pi vs "Magistral Small 1.2" at
   AA). It is **not** used to guess a slug for an AA row: for the 181 rows
   the leaderboard cannot join there is no list of valid slugs to choose
   from, so a model could only abstain or invent one. Laya is not used: it is
   the typed prompt-category classifier (one choice over the seven prompt
   categories) and has no name-matching task. Step J0 below measures whether
   the LLM adds anything before it is wired.

Steps: J0 — **done 2026-12-21, see [`docs/research/2026-12-21-gdpval-join-tiers.md`](../research/2026-12-21-gdpval-join-tiers.md): the cascade leaves no row unjoined, the id map agrees on 96 %, derived names on 88 %, the LLM found 3 of 3 real matches with no false positive; J3 was go here and dropped later, see below** — offline evaluation on the raw rows against the restored store as
ground truth (derived slug vs id map vs the existing LLM matcher, counted per
tier) → `docs/research/`; J1 — id capture, signed Elo, id map, derived slugs,
drop count log (**done**); J2 — raw store (**done**); J3 — ~~matcher reads the raw store~~ **dropped
2026-12-21**: the matcher already sees the derived slugs (they are keys of
`gdpval_scores`) and is starved by its candidate pre-filter instead, see
[`2026-12-21-unscored-pi-models.md`](2026-12-21-unscored-pi-models.md); J4 — `SCRAPE_VERSION` 5, CHANGELOG.

Red-first tests, from a fixture trimmed from the real 2026-12-21 page (a
Mistral row without a page pair, a negative-Elo row, a multi-variant family, a
renamed family): each row lands under the expected slug; a derived slug never
overwrites a real one; the drop count is logged. Provenance gets the same
join. Files: `src/scan-runner.ts` (both extractors, the leaderboard fetch,
the log line), `test/aa-gdpval-scrape.test.ts`, a fixture under `test/`,
`CHANGELOG.md`.

**Decisions (owner):** all decided 2026-12-21; the post-scan live check is
tracked in Status.

1. ~~**Second fetch per scan.**~~ **Decided 2026-12-21: yes, fail-open —
   implemented in PR #253 (`003c90d`).** The id-map fetch adds one leaderboard
   request per forced scan; a degraded fetch keeps stored rows and leaves the
   scan unstamped.
2. ~~**Derived slugs at all?**~~ **Decided 2026-12-21: yes, fill-if-absent only
   — implemented in PR #253 (`003c90d`).** A derived slug never overwrites a
   real slug; rows without an authoritative join stay in the raw store.
3. ~~**LLM tier (step 8).**~~ **Decided 2026-12-21: measure first, then do
   not wire the raw-store matcher (J3 dropped).** J0 showed the matcher already
   sees derived slugs and is limited by its candidate pre-filter instead; Laya
   is not used for name matching.

**Verified against:** `main` at `1bc5f80` and the GDPval-AA and leaderboard
pages fetched 2026-12-21, run through the real `extractGdpvalScores`
(`/tmp` probe, not committed). **Not verified:** when AA shrank the embedded
pairs (no page history; the store went 454 → 337 before 2026-12-21, which
suggests earlier partial scrapes); whether AA's ids are stable across their
own redesigns (AA's API docs say so).
