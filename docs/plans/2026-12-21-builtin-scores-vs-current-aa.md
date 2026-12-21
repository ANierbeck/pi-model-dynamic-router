# Builtin scores and scraped scores are not on one measure

**Status:** proposed (2026-12-21); owner direction given the same day ("if AA
changed the measurement, we must adapt to the new measure"), the concrete
rule and the open decisions below are not decided yet.
Related: [`2026-12-21-gdpval-identity-join.md`](2026-12-21-gdpval-identity-join.md)
(merged; it made the scrape read the highest variant, which exposed this),
measurements in [`docs/research/2026-12-21-builtin-vs-aa-scale.md`](../research/2026-12-21-builtin-vs-aa-scale.md).

**Problem:** `gdpval_builtin` entries (36, hand-set, of different dates) win
over scraped AA values (`setCache` merges builtins last). For 11 keys AA has a
current row, and the builtin deviates from it by −663 to +247 (median −124),
with no uniform offset; for 25 keys AA has no row at all. The router therefore
ranks and filters models against numbers of two different origins and dates:
`claude-sonnet-5` clears the `design` floor (1600) only by its builtin 1603
(AA now 1473), `mistral-small-3-2` clears `standard` (300) only by 478 (AA now
−185). A group floor is a threshold in AA units, so a pinned value that does
not move with AA silently breaks the meaning of the floor.

**Solution (proposal, one rule):** Where AA has a current row for a key, the
scraped value is the measure and wins. A builtin only fills a key AA does not
have (fill-if-absent, the direction of the derived slugs). Consequences:

1. `setCache` merges builtins UNDER the scraped scores instead of over them;
   the self-heal in `resolveSlug` and `setGdpval` keep their meaning (restore
   missing builtins), so no scoring collapse like 2026-08-23 returns.
2. The 25 builtins without an AA row stay as they are (the only value there is),
   but are visible as such: `/router status` / the scrape summary lists how many
   scores are builtin-only.
3. The 11 builtins with an AA row stop applying; a one-time log line names
   them with both values, so the change is traceable.
4. The effect on groups is real and is shown before it ships (research note
   §3): `claude-sonnet-5` leaves `design`, `mistral-small-3-2` leaves
   `standard`; `claude-opus-5-5`, `claude-opus-5` stay in.

**Open decisions (owner):**

1. **AA wins where it has a row — yes or per key?** Recommendation: yes for all;
   a model that must stay in a group against AA's value belongs in the user
   layer (`router-config.user.json`), where a deliberate choice is allowed.
   `claude-opus-5-5` 1900 (owner decision 2026-09-27) clears every floor with
   1866 anyway.
2. **Are the group floors still right on the current scale?** They were chosen
   against old values (`design` 1600 sits just under the builtin 1603).
   Recommendation: check them against the live distribution after this change,
   in their own plan (one problem), not here.
3. **Max variant only?** AA lists several effort levels per model; the router
   uses the highest. Left as is; recorded in the research note.

**Steps (after approval, red-first):** (a) a test that a scraped row beats a
builtin for the same key and a builtin fills an absent key (red against the
current merge order); (b) swap the merge order in `setCache` + the self-heal;
(c) the one-time log line and the builtin-only count in the status line;
(d) CHANGELOG; gates.

**Verified against:** `003c90d` (main), the AA page of 2026-12-21 replayed
through the J1 extractor, `router-config.json`. Not checked: the AA scale
version of each builtin, the effect on each group's final ranking.
