# Score new models the router cannot rate today

**Status:** in progress (2026-12-22): decision 2 taken on the S1 measurement
([`docs/research/2026-12-22-briefcase-gdpval-fit.md`](../research/2026-12-22-briefcase-gdpval-fit.md),
ADR-0041 accepted; estimate merged in PR #259 (`cc4e2c3`)); S2/S3 not needed
(the Briefcase column is already stored), S4 and S6 implemented. Approved
(2026-12-21) by the owner. Decision 1 taken the same day: **no AA account and
no API key** — the Free API source (step S5) is dropped, the leaderboard
payload is the only source. Open decisions below. Depends on
[`2026-12-21-score-store-retention.md`](2026-12-21-score-store-retention.md):
a second source must not be able to wipe what the first one delivered, so that
plan's diff mechanism landed first (PR #252, `e5d7090`). The identity join it
builds on is its own plan,
[`2026-12-21-gdpval-identity-join.md`](2026-12-21-gdpval-identity-join.md).

**Problem:** A model that Pi already serves can have no score in the router,
and then it never takes part in routing. The Mistral bridge registers
`mistral-bridge/mistral-5-0-flash` and `mistral-5-0-nano` (verified in Pi's
model store on 2026-12-21); the router sees both and excludes them
(`require_score_column` in `planning`; groups with a `min_gdpval` floor fail a
null score by design — `standard` 700 and `code_complex` 1100 in the owner's
layer; the other groups were not traced). The cause is the router's single
quality source: the AA GDPval-AA page (`gdpval_url`). That page lists 323
models (14 Mistral) but **no Mistral 5 model** — AA has not benchmarked it on
GDPval-AA (that the scan kept only 46 of the 323 is a separate defect, see
[`2026-12-21-gdpval-identity-join.md`](2026-12-21-gdpval-identity-join.md)) —
and the capability extraction returns 0
profiles (`[scan] No capability profiles extracted - AA payload shape may have
drifted`). AA does rate the new models — on other measures: Intelligence Index
36.7 (Mistral 5 Flash Max) and 33.3 (Nano Max), 1M context — but the router
reads none of that. So the gap is a missing quantity, not only a broken
extractor: even a perfect GDPval-AA scraper would not produce a GDPval Elo for
a model AA has not benchmarked on it. Data: [`docs/research/2026-12-21-aa-score-sources.md`](../research/2026-12-21-aa-score-sources.md) §2–4.

**Solution:** Add a second, independent AA source for the *model list* —
Intelligence Index, context window, prices — keyed by AA's `release.slug`, and
let the router use it for models the GDPval source does not rate.

1. **One normalized row**, source-agnostic: `{slug, name, creator,
   intelligence_index, context_window?, price_in?, price_out?, variant?}`.
   Everything downstream reads this row, never a source's raw shape.
2. **Source (decision 1, taken: no key).** The public leaderboard payload
   (`/leaderboards/models`): no key, one fetch, 309 records / 214 slugs,
   carries the context window — and is the same fragility class as today's
   scrape, so it gets a trimmed fixture from the real page and a
   "payload drifted" log line like the existing extractors. The official Free
   API (`/api/v2/language/models/free`) needs an account and a key and is
   **not used** (owner: no key, none wanted); the normalized row of step 1
   keeps a second source possible later without rework.
3. **Store** the rows as `aa_models` in the scan cache through the retention
   plan's diff module — no wholesale replace.
4. **Identity.** Match AA's `release.slug` to the Pi model id with the
   existing slug resolution (`resolveSlug`); `mistral-5-0-flash`/`-nano` match
   exactly. One slug has several effort variants with very different indices
   (decision 4), so a Pi model maps to a *variant*, not to the slug.
5. **Use of the new axis (decision 2, taken: option B).** The S1 measurement
   selected the calibrated estimate; the alternatives considered were:
   (A) `intelligence` as a fourth entry of
   `CAPABILITY_COLUMNS` (`briefcase`, `coding`, `reasoning`), so a group can
   `score_by: intelligence` — this never lets an unrated model pass a
   `min_gdpval` gate; (B) a **calibrated GDPval estimate** — a monotone fit of
   Elo on the index over the models that have both — written next to the
   measured values, flagged `estimated` (no tie-break against a measured equal: a float estimate never ties, ADR-0041). B gives
   new models a place in the gated groups; A alone leaves them out of every
   group with a floor.
6. **Documented.** AA attribution in the README and in the `/router status`
   section for the source; the key (if any) is read through Pi's credential
   mechanism, never stored in this repo.

Steps, each red-first where it is code:

- [x] S1 — Research: rank correlation of Intelligence Index against GDPval-AA
  Elo on the slugs both sources rate (offline, from the leaderboard payload and
  the restored cache) → `docs/research/`. **Decision 2 is taken on this
  number**; a weak fit means A only.
- [x] ~~S2~~ — not needed: the models-page Briefcase column the router already stores is the same payload's Elo scale; no second extractor or store (research §What was not measured). S2 was: Normalized row and the leaderboard-payload extractor, with a fixture
  trimmed from the real page (Mistral 5, Mistral Large 4, a multi-variant
  model).
- [x] ~~S3~~ — not needed, see S2. S3 was: Store `aa_models` via the retention plan's diff; shrink guard applies.
- [x] S4 — option B only; the Briefcase column already exists as `score_by` (option A) — The axis use chosen in decision 2 (column and/or estimate).
- ~~S5 — Free-API source~~ — dropped (owner decision 2026-12-21: no key).
- [x] S6 — README attribution, `/router status` line, CHANGELOG.

Out of scope: the Pro API (paid; would carry `gdpval_aa_elo` directly); how
*felt* quality ranks models (own plan); who owns the context window — the
bridge reports what Vibe tells it and falls back to 128k (verified via the
bridge session on 2026-12-21), and the router's own context handling is not
changed here.

**Open decisions (owner):**

1. ~~Source order~~ — **decided 2026-12-21:** leaderboard payload only, no
   account, no key.
2. ~~**Axis use, A or B.**~~ **Decided 2026-12-22: option B, the calibrated
   Briefcase estimate (ADR-0041, PR #259).** An estimated score is never shown
   as a measured one.
3. **Attribution and terms.** AA requires attribution for its API (not used
   now); for the page payload their Terms of Use were not read in full (see
   below) — read them before any further AA payload source ships.
4. **Variant mapping.** Which AA effort variant stands for a Pi model — the one
   whose name matches the Pi model's reasoning setting, or the highest? Needs
   one example from you (Mistral 5 Flash is "Max" on AA; Pi lists plain
   "Mistral 5 Flash (Preview)").
5. **Whether this ships as 2.1.0 or a patch.** New behaviour (an estimated
   GDPval score) — the release decision is yours (AGENTS.md §1).

**Verified against:** `main` at `1bc5f80` and live probes of 2026-12-21:
`router-defaults.yaml` (`gdpval_url`), `src/types.ts` (`CAPABILITY_COLUMNS`),
`src/routing.ts` (`scoreColumnGateFailure`, strict null-fails floors), the
router log lines quoted above, Pi's model store (the two bridge models), the
real GDPval-AA and leaderboard pages through the router's own extractors, and
AA's API docs and OpenAPI spec. **Not verified:** what the Free API actually
returns (spec read, no key, no request made); whether a Pro key lists a
GDPval-AA Elo for Mistral 5; AA's Terms of Use on automated page fetches (a
fetch of the public page is what the router already does for GDPval-AA; the
terms were not read); how the groups other than `planning`, `standard` and
`code_complex` treat an unrated model.
