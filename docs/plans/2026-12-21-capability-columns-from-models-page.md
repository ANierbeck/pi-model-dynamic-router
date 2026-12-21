# Capability columns: read them from the AA models page, and notice drift

**Status:** implemented on branch `fix/capability-columns-models-page` (2026-12-21), PR pending. Direction chosen by the owner the same
day: **keep scraping Artificial Analysis** (no API key, no switch to Epoch),
consciously carrying the terms-of-use risk (research note
[`2026-12-21-benchmark-source-selection.md`](../research/2026-12-21-benchmark-source-selection.md)
§6). All three open decisions taken (2026-12-21).

**Problem:** The `briefcase`, `coding` and `reasoning` columns have been dead
since AA moved their fields. `extractCapabilityProfiles`
(`src/scan-runner.ts`) reads the GDPval page, which today carries none of
`briefcaseElo`, `scicode`, `terminalBench40`, `hleDiamond` (0 occurrences);
it returns 0 profiles and the scan logs
`No capability profiles extracted - AA payload shape may have drifted`. The
groups `code_complex` (`score_by: coding`), `design` (`briefcase`) and
`planning` (`reasoning`) therefore rank on 47 profiles frozen in the cache,
and no new model (Claude Opus/Sonnet 5.6, Mistral 5) gets a column value. It
is the second time this happened: the
[2026-10-10 plan](2026-10-10-model-identity-and-quality-cascade.md) records
the same extractor as "silently dead since 2026-10-04" because its test
fixture did not match the live payload. Nothing noticed this time either
until a human compared the pages.

Two things are wrong and belong together: the extractor reads the wrong page
(field names and location changed), and nothing tells the owner when a
column stops being filled.

**What the data says** (research note §1, §4; all measured 2026-12-21):

- The AA models leaderboard (`leaderboard_models_url`, already fetched on
  every AA scrape for the id map — **no new request**) carries 320 records with
  `release.slug`, `suffix` (effort variant) and a generic `scores` map keyed
  by evaluation id: `aa-briefcase` (193 records), `terminalbench-4-1` (189),
  `frontiercode-2-0` (158), `hle-diamond` (184), `omniscience`, plus
  top-level `intelligenceIndex` (105).
- The records carry **per-variant values** (Claude Sonnet 5.5 Low → Max:
  Briefcase 1268 → 1804, Terminal-Bench 4.1 0.20 → 0.65).
- The same payload embeds an evaluation catalog (62 entries) with
  `deprecated`, `attributes` and `knowledge` per evaluation. `scicode` and
  the old Terminal-Bench are `deprecated`; their successors are not.

**Solution:**

1. **Parse the models page, not the GDPval page.** Read the record array
   generically: every record's `release.slug`, `suffix` and whole `scores`
   map, no per-field regex. Slug identity is the same `resolveSlug` path as
   the GDPval join (ADR-0012), so Pi ids such as `mistral-5-0-flash` resolve
   without a name table.
2. **Define columns over evaluation ids, resolved through the catalog.**
   `briefcase` stays `aa-briefcase` (Elo scale, unchanged semantics).
   `coding` becomes "the non-deprecated Intelligence-Index evaluations whose
   catalog `knowledge` contains `coding`" (today: `terminalbench-4-1`,
   `frontiercode-2-0`, `terminal-bench-science`) instead of two hand-named
   fields, so a successor benchmark that AA tags the same way joins without
   a code change and a deprecated one leaves on its own. `reasoning` keeps
   its three named inputs (decision of 2026-10-31); only the id spelling
   changes (`hle-diamond`, `omniscience`). Which ids feed which column is a
   small table in code that ships **no model names** (ADR-0025 B: it
   annotates evaluations, never models).
3. **One value per slug for now.** The persisted profile keeps today's shape
   (`capability_profiles[slug] = {briefcase, coding, reasoning}`) and takes
   the maximum per column across the model's variants, like the GDPval persist path. The per-level values
   in the records are what the effort-aware plan
   ([`2026-12-21-effort-aware-benchmark.md`](2026-12-21-effort-aware-benchmark.md))
   will consume; it replaces its "27 records, no per-level values" known
   limit with this finding. Out of scope here.
4. **A drift alarm per column.** Whenever the AA scrape runs (first scan of
   a cache, a version bump, `/router scan`), count the profiles each column
   received. When a column drops to 0, or below half of the count the store
   held before, the scan keeps the stored values — the retention is per row
   (a scraped profile replaces the stored one whole), so the scan first
   copies the stored value of a stale column into every scraped profile that
   lacks it — logs a warning naming the column and the page, and `/router status` shows the column as stale with the date of its
   last good fill. A column that keeps delivering some values but stays stale
   for three scrapes in a row has really shrunk: its baseline resets to what
   arrives (one info line); a column that delivers nothing never resets. This
   is the piece that would have caught both incidents.
   Check first whether `src/scan-sanity.ts` is the right home.
5. **Fixture from the live payload.** The test fixture is a trimmed copy of
   the real models page (records + catalog), captured 2026-12-21, so the
   test breaks when the extractor and the real shape disagree — the failure
   mode of 2026-10-04.

**Out of scope (own plans, §11):**

- Which benchmark each *group* sorts by (`design`: briefcase → coding;
  `code_complex`: the rebuilt `coding` formula and its 1630/1700 band). The
  owner agreed the direction on 2026-12-21; the numbers need an offline
  ranking of the real columns first, and ADR-0023 (cap 1700 absolute) is
  touched. Plan follows after step 2 below.
- The general measure. GDPval-AA is `deprecated`/`legacy` at AA and the newest
  models get no value; the gap is covered by
  [`2026-12-21-score-sources-for-new-models.md`](2026-12-21-score-sources-for-new-models.md)
  and the scale question by
  [`2026-11-24-relative-group-thresholds.md`](2026-11-24-relative-group-thresholds.md).

**Steps (red-first, each with a regression test that fails on today's code):**

0. Measure (no code) — **done**, research note §9: do the 47 stale profiles age out under the retention
   window (30 days, ≥ N absent scrapes)? If yes, `planning` (`min_score`
   35, `require_score_column`) empties on a date — that sets the urgency.
   Measure the `frontiercode-2-0` and `terminal-bench-science` value scales.
1. Test: live-shaped models-page fixture → profiles for Opus/Sonnet 5.5,
   Mistral 5 Flash/Nano — **done**. Red against today's extractor (0 profiles).
2. Generic record parser + catalog-resolved column table — **done**.
3. Test: a column that stops arriving (fixture with `aa-briefcase` renamed)
   → stored values kept, warning logged, `/router status` flags it — **done**.
   Red against today's code (silent).
4. Drift alarm and status line — **done** (`src/capability-drift.ts`, not `scan-sanity.ts`).
5. Docs: `docs/config-override.md` (columns), CHANGELOG, plan index — **done**
   (`docs/config-override.md` names no capability source, so it is unchanged).

**Decisions (owner, 2026-12-21):**

1. `coding` is a catalog rule (step 2), not two named evaluation ids —
   **decided**. It is what survives the next rename; the drift alarm is the
   safety net. If AA changes its catalog format, the alarm fires and a person
   fixes one table.
2. `coding` stays `max` of the evaluations, as today's monotonic blend —
   **decided** (provisional until the group plan's offline ranking). It only
   orders candidates inside a group (floors and caps stay on GDPval), so a
   wrong choice shifts ranks and never admits or drops a model. The store
   holds the computed value, so a later formula change recomputes on the next
   scan; models absent from that scrape keep the old-formula value until
   retention lets them go.
3. No new ADR — **decided**. The column definition moving from field names to
   catalog rules is an implementation detail of ADR-0023 round 2; if the rule
   reading proves brittle, this plan is revised.

4. Zero values (research note §9: 41 of 189 `terminalbench-4-1` records are
   0) are treated as **not measured** and stay absent — the old extractor's
   rule (absent is the signal, never 0), and the safe side: a missing column
   value only drops the model to the GDPval order inside the group and never
   gates anything. `omniscience` is read from the top-level record field, not
   from `scores`.

**Verified against:** `main` at `003c90d`; live AA pages fetched 2026-12-21
(GDPval page 20:57, models leaderboard evening); research note
[`2026-12-21-benchmark-source-selection.md`](../research/2026-12-21-benchmark-source-selection.md).
Not checked: the `frontiercode-2-0` value scale, whether record order or the catalog format is stable
across days (one snapshot), and when AA moved the fields off the GDPval page.
Related: [`2026-10-04-aa-multi-benchmark-sourcing.md`](2026-10-04-aa-multi-benchmark-sourcing.md)
(introduced the columns), [`2026-12-21-gdpval-identity-join.md`](2026-12-21-gdpval-identity-join.md),
[`2026-12-21-score-store-retention.md`](2026-12-21-score-store-retention.md).
