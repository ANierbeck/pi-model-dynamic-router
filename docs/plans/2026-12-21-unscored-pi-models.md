# Pi models the matcher can resolve stay unscored

**Status:** withdrawn (2026-12-21) — measured: it would change nothing for
the models it was written for (see "Why withdrawn"). Nothing was implemented.
Related:
[`2026-12-21-gdpval-identity-join.md`](2026-12-21-gdpval-identity-join.md)
(step J3 of that plan was dropped in favour of this one),
[`2026-12-21-score-sources-for-new-models.md`](2026-12-21-score-sources-for-new-models.md)
(models AA has not benchmarked at all — not this problem).

## Why withdrawn

The owner's condition on 2026-12-21 was "implement it if it really brings
something". It does not, for these reasons (all measured on the replayed J1
scrape and the real `model-map.yaml`):

- **The eight models are excluded on purpose, before any matching.**
  `model-map.yaml` maps `ministral-3b/8b/14b-{2512,latest}` and
  `mistral-large-{2512,latest}` to an explicit `null` (stage 0 of
  `resolveSlug`, which beats the LLM match, the cache and the algorithmic
  matcher), and `shouldExclude` drops the small Ministral sizes by shape. A
  better candidate list or an alias rule is never reached for them.
- **Their scores would be far below the floors anyway.** AA lists Ministral 3
  3B / 8B / 14B at 39 / 224 / 257 and Mistral Large 3 at 430; the group floors
  are 300 (`standard`), 1600 (`design`) and 1630 (`code_complex`). Only
  Mistral Large 3 would clear a floor (`standard`, 300), and Mistral Large 4
  is already in the pool.
- **The 5 remaining unscored models are not on AA** (not this problem).
- **The rest of the unscored set** (206 of 510 Pi models, almost all
  OpenRouter long tail) was not shown to profit: the relaxed candidates were
  not built, so no gain was measured there. A claim "it helps" would be a guess.

The map's comments ("not benchmarked") date from 2026-08-14 (`225c7e3`) and
are out of date for these rows — AA has them now. That is a one-line owner
decision on the map, not a code change, and not recommended: the scores
would not make any of these models routable.

The earlier text of this plan said "eight of them DO have an AA row" as if
that were a defect. That was true of the AA page but missed the explicit
`null` entries; the original problem statement is kept below as history.

## Problem

13 of the 32 non-OpenRouter models Pi lists have no GDPval score, so
`min_gdpval` groups cannot use them. Eight of them DO have an AA row:
`mistral/ministral-14b-2512`, `-3b-2512`, `-8b-2512`, `mistral-large-2512` and
their four `-latest` aliases. (The other five are not on AA: `voxtral-small`
x2, `mistral-5-0-flash`, `mistral-5-0-nano`, `mistral-vibe-cli-latest`.)

Two causes, both measured:

1. **The LLM is never asked.** `candidateSlugs` (`src/slug-matcher.ts`) hands
   the matcher at most five candidates per model, and its rule 2 requires the
   first number of the id and of the slug to match. `ministral-14b-2512` has
   numbers `[14, 2512]`, AA's slug `ministral-3-14b` has `[3, 14]` (AA names
   the series, Mistral's id does not), so the candidate list is empty and the
   model is skipped. The router log shows it on every scan ("LLM matcher
   could not match ... ministral-14b-2512"). Shown to all 323 names the cheap
   chain model matched all three Ministral/Large rows correctly and answered
   null for the four ids with no AA row
   ([`docs/research/2026-12-21-gdpval-join-tiers.md`](../research/2026-12-21-gdpval-join-tiers.md) §3).
2. **`-latest` aliases resolve only through a `model-map.yaml` entry.** The
   map has them for some models (`mistral-medium-latest`) and not for others
   (`mistral-large-latest`); each new release needs a new entry.

## Solution

1. **Relaxed candidates for the LLM only.** When the strict pass returns no
   candidate, the matcher offers the slugs that pass the letter and variant
   rules (1, 1b) and in which every NON-DATE number of the id occurs
   (`[14]` is in `[3, 14]`; a `YYMM` token such as 2512 is a date, not a
   version). The deterministic `matchSlug` and the strict `candidateSlugs`
   stay unchanged; the LLM keeps the "omit if unsure" rule, the validity
   guard against the known slugs and `isPlausibleMatch`.
2. **Alias inheritance.** `<stem>-latest` takes the resolution (map, token or
   LLM match) of the newest dated sibling `<stem>-<date>` of the same provider
   in Pi's registry; with no sibling it stays as it is. No model name appears
   in code (§9) — the rule reads shapes, not names.
3. Both tested red-first against fixtures from the real ids above; the
   14-id live check of the research note is repeated on the new candidate
   pool before the plan is marked done.

## Open decisions (owner)

1. **Relaxed candidates** — widen the pool the LLM sees, as above. The risk is
   a wrong accepted match; the guards are the prompt rules, the known-slug
   check and the family check. Recommendation: yes.
2. **Alias inheritance** — a fixed, name-free rule is sensible: it removes a
   per-release `model-map.yaml` chore. Its limit: a `-latest` alias may point
   at a newer model than the dated sibling Pi lists; the score is then that of
   the older sibling (the same assumption the existing map entries make).
   Recommendation: yes; an explicit map entry still wins.
3. **Where an alias resolves** — at lookup time (`resolveSlug`, always
   current) or at scan time (stored with the LLM matches). Recommendation:
   lookup time.

## Verified against

`fix/gdpval-identity-join` at `7510527` and the real AA pages of 2026-12-21:
the candidate lists come from the real `candidateSlugs` on the restored store
and on the replayed J1 scrape; the router log lines are from
`~/.pi/logs/router.log`. Not checked: that Pi's registry lists a dated
sibling for every `-latest` alias, and the matcher's precision beyond the 9
ids of the research note.
