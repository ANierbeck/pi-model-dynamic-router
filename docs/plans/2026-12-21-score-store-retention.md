# A scan must not destroy the stored scores

**Status:** approved (2026-12-21) by the owner; decisions 1–3 taken with the
recommended values (the owner may still override them), decision 4 stays
open. In progress — the fix merged in PR #252 (`e5d7090`); the release
decision remains open. The root cause of the 2026-12-21 shrink is a separate
defect with its own plan,
[`2026-12-21-gdpval-identity-join.md`](2026-12-21-gdpval-identity-join.md).
The companion plan
[`2026-12-21-score-sources-for-new-models.md`](2026-12-21-score-sources-for-new-models.md)
builds on this mechanism; its GDPval estimate landed after it in PR #259
(`cc4e2c3`).

**Problem:** A scrape of the Artificial Analysis (AA) page **replaces** the
stored score data instead of updating it. `scan()` calls
`metricsModule.setGdpval(scores)` (`gdpval_scores = {...scores}`) and writes the
result back to `rt.cache.gdpval_scores`; `capability_profiles` and
`gdpval_provenance` are replaced the same way (a deliberate choice, Sourcery
PR #66/#69: rows the latest scrape dropped must not linger as stale data).
Any non-empty extraction wins, however small. On 2026-12-21 a forced
`/router scan` met a page that now embeds 46 of the models it used to list:
`gdpval_scores` fell from 337 to 80, `mistral-large-4-0` lost its score
(1431.08 → none) and dropped out of every group that had it as a candidate.
Nothing guarded the stores: `checkScanSanity` counts the models that survive
in the *new generation* and runs after the stores were already overwritten;
`mergeExternal` only fills keys absent in memory, so the shrunken set is
persisted as the truth. The owner restored the data by hand from a month-old
backup. Measurements: [`docs/research/2026-12-21-aa-score-sources.md`](../research/2026-12-21-aa-score-sources.md) §1–2.

The same defect threatens every future source (see the companion plan): a
partial payload from any source would wipe what the others delivered.

**Solution:** Apply a scrape as a **diff against the stored set** instead of a
replacement, in one pure, separately testable module
(`src/score-store-diff.ts`) that all three stores share.

1. **Diff.** `diffScores(previous, scraped)` returns `added`, `changed` and
   `missing` (stored rows the scrape did not contain).
2. **Added and changed rows apply at once** — fresh data always wins.
3. **Missing rows are kept, not deleted.** Each store gets a last-seen record
   (`score_last_seen`: store → slug → timestamp of the last scrape that
   contained the row). A row is dropped only when it has been absent for the
   retention window (decision 1) *and* at least *N* successful, non-partial
   scrapes. This keeps the PR #66/#69 guarantee — stale rows do not live
   forever — without letting one bad payload erase the history.
4. **Shrink guard.** If the scrape contains less than a threshold of the
   stored rows (decision 2), it is classed **partial**: added and changed rows
   still apply, nothing is dropped, absence counters do not advance, the scan
   logs `[scan] AA payload shrank 337 -> 46 rows; kept the stored rows` at
   warn level, and `scrape_version` is not stamped (an unstamped cache retries on the next
   scan; an already stamped one stays stamped).
   This mirrors `checkScanSanity` check 3 (regression against the previous
   snapshot), but on the data itself and *before* it is persisted.
   Three refinements from the review round (2026-12-21): the shrink baseline
   counts only rows the last complete scrape delivered (rows merely retained
   do not inflate it, or a key rename would lock the store partial); the first
   scrape under a new `SCRAPE_VERSION` purges rows the fixed extractor no
   longer emits at once (the guard still applies); Ollama estimates in
   `gdpval_scores` are recorded in `gdpval_estimated` and removed by a score
   scrape instead of aging next to real rows.
5. **Visible.** The last diff summary (`score_scrape_last`: timestamp, stored,
   scraped, added, changed, missing, partial) is persisted and shown in
   `/router status`, so the next incident is a status line, not a forensic
   session.
6. **Untouched:** an empty extraction stays a no-op (today's behaviour);
   `mergeExternal` and the multi-process save contract stay as they are;
   `gdpval_builtin` stays the config layer above the cache.

Red-first tests (each must be seen failing against today's replace):
a partial scrape (46 of 337) keeps all 337 rows; the same for
`capability_profiles` and `gdpval_provenance`; a genuinely removed row survives
the first absent scrape and is dropped after the retention window; a changed
value is overwritten; the guard flags exactly at the threshold; an empty
extraction changes nothing; the persisted summary is written. Files:
`src/score-store-diff.ts` (new), `src/scan-runner.ts` (the three write sites),
`src/types.ts` (`Cache` fields), `src/commands.ts` (`/router status` line),
`CHANGELOG.md`.

**Open decisions (owner):**

1. **Retention window.** How long may a row be absent before it is dropped?
   Recommendation: 30 days **and** 3 successful non-partial scrapes (the
   router already treats 30 days as the scan-cache lifetime).
2. **Shrink threshold.** Recommendation: treat a scrape below 50 % of the stored
   rows as partial (the value `checkScanSanity` check 3 already uses).
3. **Rollback copy.** Keep one rolling copy of the three stores before a diff
   that drops or changes more than a handful of rows (`score-stores.prev.json`
   next to the cache), so a bad accepted scrape can be undone by hand without a
   month-old backup? Recommendation: yes — one file, overwritten each time.
4. **Whether this ships as 2.0.3.** It changes what a scan does with the
   stores; the owner decides the release (AGENTS.md §1), not this plan.

**Verified against:** `main` at `1bc5f80` (2026-12-21). Checked in code:
`src/metrics.ts` `setGdpval`, `src/scan-runner.ts` (`scan()` write sites, the
"REPLACE, not merge" comments), `src/cache.ts` (`mergeExternal`, `saveCache`),
`src/scan-sanity.ts` (`checkScanSanity`, check 3). Checked in data: the cache
before/after the 2026-12-21 scan and the 2026-11-22 backup (research note §1).
**Not verified:** how many scrapes between 2026-11-22 and 2026-12-21 had
already shrunk the stores in steps (no history exists — which is the point of
step 5); that 50 % is the right threshold (it is the existing ratio, not a
measured one).
