# Artificial Analysis score sources and the 2026-12-21 score-store wipe

Measurements behind three plans:
[`2026-12-21-score-store-retention.md`](../plans/2026-12-21-score-store-retention.md)
(a scrape must not destroy the stored scores),
[`2026-12-21-gdpval-identity-join.md`](../plans/2026-12-21-gdpval-identity-join.md)
(the scrape drops most leaderboard rows) and
[`2026-12-21-score-sources-for-new-models.md`](../plans/2026-12-21-score-sources-for-new-models.md)
(models Pi already serves but the router cannot score). Everything below was
measured on 2026-12-21 against `main` at `1bc5f80`; "not verified" marks what
was only read, never run.

## 1. What a forced `/router scan` did to the score stores

The owner refreshed the Mistral bridge's model list, then ran `/router scan`.
That scan forces the Artificial Analysis (AA) scrape (`needsGdpvalScrape` with
`force`). The stores in `dist/.cache/scan-cache.json`, before and after:

| Store | Before the scan | After the scan | Backup of 2026-11-22 |
|---|---|---|---|
| `gdpval_scores` | 337 | 80 (the 46 scraped rows plus the built-in rows; a few overlap) | 454 |
| `gdpval_provenance` | not recorded | 46 | 428 |
| `capability_profiles` | not recorded | 27 (kept: extraction returned 0) | 47 |

The "before" count of `gdpval_scores` was read at 09:54 local, the "after"
count at 10:02; the log line `[scan] No capability profiles extracted - AA
payload shape may have drifted` carries the 08:58Z scan.

Consequence, measured with the router's own `lookupGdp`:

| Ref | Score before the restore | After the restore |
|---|---|---|
| `mistral-bridge/mistral-large-4-0` | `null` (slug unresolved) | 1431.08 (`mistral-large-4-preview`) |
| `mistral-bridge/zai-glm-5-3-flash` | `null` | 1648.28 |
| `mistral-bridge/zai-glm-5-3` | 1658.58 | 1658.58 |

`mistral-large-4-0` was routing candidate 1/2 of `standard`, `bulk_reader` and
`code_writer` at 08:37Z and was in no group after the scan.

**Why nothing stopped it.** `setGdpval` replaces the in-memory map
(`src/metrics.ts`), and `scan()` writes the result back with
`rt.cache.gdpval_scores = metricsModule.getGdpval()` whenever the extraction is
non-empty. `checkScanSanity` (`src/scan-sanity.ts`) counts the MODELS that
survive in the new generation, and it runs after the stores were overwritten.
`mergeExternal` (`src/cache.ts`) only fills keys that are absent in memory, so
the shrunken set is persisted as the new truth.

**Restore.** The current cache won for every key it had; the 2026-11-22
backup filled only absent keys: `gdpval_scores` +378 (458), `capability_profiles`
+20 (47), `gdpval_provenance` +386 (432), `model_score_cache` +5. Overlap of
76 slugs: median ratio of current to backup 1.000, 56 identical (±1), 20
changed within ±25 % (Elo noise and `glm-5-3`/`glm-53` variant swaps) — no
scale break. A safety copy of the pre-restore file was kept next to the cache.
A restore on disk survives other running Pi processes: their `saveCache` runs
`mergeExternal` when the file changed, which fills the keys they lack.

## 2. The GDPval-AA page today

`gdpval_url` (`router-defaults.yaml`) is `https://artificialanalysis.ai/evaluations/gdpval-aa`.
Fetched and fed through the real `extractGdpvalScores` /
`extractGdpvalProvenance` / `extractCapabilityProfiles` (after the same
`\"` → `"` normalization `scan()` applies): **46 scores, 46 provenance rows,
0 capability profiles**, and no Mistral model. Earlier scrapes produced 337–454
scores.

**Correction (same day, root cause).** A first reading of these numbers was
"the page no longer embeds the full leaderboard". That is wrong. The page
still embeds the complete GDPval-AA table as Format B rows
(`{"id":<uuid>,"displayName","creator","elo","confidenceInterval","releaseDate"}`):
**323 rows, 323 distinct ids, 42 creators, 14 of them Mistral** — including
`Mistral Large 4 Preview` at 1434.02 (the restored store holds 1431.08 for
`mistral-large-4-preview`) and `Mistral Medium 3.5` at 771.34. The rows carry
no slug. `extractGdpvalScores` joins a row to a slug through the page's
`"slug":…,"name":…` pairs (exact display name, then the paren-stripped label
key); the page now carries only **81 such pairs** (the chart selection —
the chart header reads "27 of 323 models"). Breakdown of the 323 rows through
the real extractor's rules:

| Outcome | Rows |
|---|---|
| joined by exact display name | 27 |
| joined by label key | 43 |
| **dropped: no slug to join to** | **226** (13 of the 14 Mistral rows) |
| **dropped: negative Elo** (the Format B regex reads `[0-9.]+`) | 27 |

The 70 joined rows collapse to the 46 keys the scan stored. So the source is
right and complete; the **identity join** depends on an incidental part of the
payload that AA shrank, and the extractor drops unjoinable rows silently.

**Better identity source.** Every Format B row carries AA's stable model
`id`, which AA recommends as the identifier. The leaderboard page (§3) maps
`id` → `release.slug` for **142 of the 323 ids**; the Free API (§4) returns
`id` and `slug` for every model it lists. A deterministic slug from the
display name (drop the parenthetical, `.` → `-`, non-alphanumerics → `-`)
equals AA's `release.slug` on **130 of the 142** id-joined rows; the 12
mismatches are renamed families (`magistral-small-1-2` vs
`magistral-small-2509`, `command-a` vs `command-a-plus`) and date/qualifier
suffixes. Of the 181 rows the leaderboard cannot join, the derived slug is a
key of the 2026-11-22 store for 167.

**Mistral 5 is not on the GDPval-AA page at all** (no `Mistral 5` string in
the payload). No GDPval source can rate it until AA benchmarks it; that gap
is independent of the join defect.

## 3. The AA leaderboard page (`/leaderboards/models`)

No key needed; the payload embeds **309 model records, 214 distinct
`release.slug` values**. A record carries `release.slug`, `name`, `suffix`
(the reasoning-effort variant), `isReasoning`, `isOpenWeights`, `parameters`,
`contextWindowTokens`, `intelligenceIndex`, `omniscience`, prices, output speed
and latency. It carries **no GDPval field** (0 of 309 records).

| `release.slug` | Variant | `intelligenceIndex` | `contextWindowTokens` |
|---|---|---|---|
| `mistral-5-0-flash` | Max | 36.67 | 1,000,000 |
| `mistral-5-0-nano` | Max | 33.28 | 1,000,000 |
| `mistral-large-4` | High | 24.40 | 1,000,000 |
| `mistral-large-4` | Medium | null | 1,000,000 |
| `claude-opus-5-5` | 5 variants | 31.8 – 55.1 | 1,000,000 |

The slugs `mistral-5-0-flash` / `mistral-5-0-nano` equal the model ids the
Mistral bridge registers in Pi, so no fuzzy matching is needed for these two.
One slug has several records (one per reasoning-effort variant) with very
different indices, so a mapping must say which variant a Pi model stands for.

## 4. The official AA API (read from the docs and the OpenAPI spec; never called)

- Base `https://artificialanalysis.ai/api/v2`, key in the `x-api-key` header,
  keys belong to an organisation. Attribution to artificialanalysis.ai is
  required; use is subject to AA's Terms of Use and Data Platform Terms
  (not read in full).
- **Free tier**: `GET /api/v2/language/models/free` (paged). Per model: `id`,
  `name`, `slug`, `release_date`, `model_creator`, the Intelligence Index, the
  Coding and Agentic Index (always `null`: AA no longer publishes them), six
  Capability Indexes (finance/accounting, strategy/ops, legal,
  healthcare/medical, engineering, economics), prices, Performance v3 headline
  means. **No GDPval, no context window.** 100 requests per 24-hour window.
- **Pro tier**: `GET /api/v2/language/models` adds the full evaluation set —
  `gdpval_aa_elo`, `gdpval_aa_normalized`, `aa_briefcase_elo`, Terminal-Bench,
  SciCode, `hle` and more — and the context window. 500 requests per window.
- AA recommends the stable `id` / creator id as identifiers; slugs and names
  may change. Fields are deprecated, not renamed. The v1 Data API returns
  `410 Gone` from 2026-12-16 (the router does not call it).
- The Intelligence Index is versioned (v5.1 now); scores are comparable
  within a major version only.

Not verified: whether a Pro key lists a GDPval-AA Elo for Mistral 5; the real
JSON of the Free endpoint (the spec was read, no request was made); AA's
Terms of Use on automated page fetches.
