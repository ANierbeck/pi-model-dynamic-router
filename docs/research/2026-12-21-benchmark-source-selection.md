# Which benchmark source should the router read?

Measured 2026-12-21, evening. Question from the owner: which benchmark page
is best suited for routing, given how many options exist, and can the
reading adapt by itself instead of being rebuilt every time a source
changes. Inputs: the AA GDPval page and AA models leaderboard of that day,
Epoch AI's CSV downloads, BenchLM's JSON, web search for further
candidates, and the model list Pi reports (`pi --list-models`).

## 1. Starting point: the router's current measure is drying up

- The capability columns (`briefcase`, `coding`, `reasoning`) are read from
  the GDPval page. That page no longer carries their fields
  (`briefcaseElo`, `scicode`, `terminalBench40`, `hleDiamond`: 0
  occurrences each); `extractCapabilityProfiles` returns 0 profiles. The
  cache still holds 47 profiles from older scrapes. When AA moved the
  fields was not checked.
- AA's own evaluation catalog (embedded in the models leaderboard) marks
  `gdpval-aa` (GDPval-AA v2.1) as `deprecated: true`,
  `attributes: ["legacy"]` — no longer part of the Intelligence Index
  v5.1. It is still run on some new models (Claude Opus 5.6 and Sonnet 5.6
  got rows today), but the newest families are not: 68 models-page records
  carry AA-Briefcase without a GDPval value (GPT-6.3 Astra, Gemini 4,
  GLM-5.4, MiniMax-M4, Mistral 5 Flash and Nano, …), only 27 the other way
  round.
- The two inputs of today's `coding` formula, `scicode` and
  `terminalbench-4-0`, are `deprecated` as well. Their successors are
  `terminalbench-4-1` and `frontiercode-2-0`.

## 2. Candidates

| Source | Access | Terms | Shape | Fresh | Per effort |
|---|---|---|---|---|---|
| AA GDPval page | HTML/RSC payload, no key | AA ToU (§3) | display-name rows, Elo | rows added today | yes (name suffix) |
| AA models leaderboard | HTML/RSC payload, no key | AA ToU (§3) | records with `release.slug`, `suffix`, generic `scores` map, evaluation catalog | today | yes (`suffix`) |
| AA API v2 free | JSON, key + attribution | API terms | Intelligence Index, capability indexes; coding/agentic index `null` (spec only) | — | not checked |
| Epoch AI | CSV/ZIP download, no key | CC BY 4.0 | `benchmarked_models.csv` (ECI per model), one CSV per benchmark, `benchmark_metadata.csv` | 2026-12-21 | ECI no; some benchmarks yes |
| BenchLM | JSON (schema 1.0), no key | CC BY-NC 4.0 — commercial use needs a license | per-model category scores (coding, reasoning, agentic, knowledge, math) | 2026-12-21 | no |
| LMArena dataset | parquet on Hugging Face | not checked | human-preference Elo per arena | text arena reported out of sync since 2026-11-22 (HF discussion) | partly |
| SWE-bench | `leaderboards.json` on GitHub | — | one benchmark | newest entries 2026-02 (SWE-bench issue #691) | — |
| Terminal-Bench (harbor hub) | leaderboard page | not checked | model + agent pairs | 2026-12-16 | yes |

SWE-bench is out (stale). LMArena measures preference, not task
capability, and was not measured further. Terminal-Bench scores a model
together with its agent harness, so it is a cross-check, not a source.

## 3. Coverage of the models Pi offers

Pi lists 366 models: 16 `claude-bridge`, 9 `mistral-bridge` (together the
"active" set below) and 339 `openrouter`. Matching uses one normalization
for every source (lowercase, last path segment, `.`→`-`, optional `-latest`,
`zai-`, `-0`, `-preview` and date suffixes). Source-specific naming is not
resolved, so a source whose slugs differ from Pi's ids is undercounted
(e.g. Epoch's `mistral-5-flash-preview` vs Pi's `mistral-5-0-flash`).

| Source | active (25) | openrouter (339) |
|---|---|---|
| AA models: any record | 9 | 63 |
| AA models: GDPval value | 5 | 43 |
| AA models: AA-Briefcase | 9 | 61 |
| AA models: Terminal-Bench 4.1 | 9 | 59 |
| AA GDPval page | 14 | 110 |
| Epoch ECI | 18 | 112 |
| BenchLM coding | 17 | 99 |

The AA models page lists the current generation only (320 records, 217
slugs): `claude-opus-4-*`, `claude-sonnet-5`, `claude-fable-5`/`5-1` are
missing there, but present on the GDPval page and in Epoch. It is the only
source that has Mistral 5 Flash and Nano under Pi's exact ids, with
Briefcase, Terminal-Bench 4.1 and the Intelligence Index.

## 4. What the AA models page carries

- 320 records; `suffix` gives the effort variant (High 25, Max 18, Low 18,
  Xhigh 16, Medium 15, the five "… Default Fallback" forms 5 each,
  Non-reasoning 29, Reasoning 25, none 139).
- `scores` is a map from evaluation id to value. Coverage (records):
  `aa-briefcase` 193, `terminalbench-4-1` 189, `hle-diamond` 184,
  `terminal-bench-science` 161, `frontiercode-2-0` 158,
  `gdpval-aa-normalized` 152, `gdp-pdf` 110; top-level
  `intelligenceIndex` 105.
- `gdpval-aa-normalized` equals the GDPval page's Elo exactly (152 of 152
  name matches, largest difference 0.000).
- Every column has per-variant values, e.g. Claude Sonnet 5.5 Low → Max:
  Intelligence Index 23.1 → 52.0, Briefcase 1268 → 1804, Terminal-Bench 4.1
  0.20 → 0.65.
- An evaluation catalog (62 entries) describes each evaluation id: name,
  `deprecated`, `attributes` (`intelligence-index`, `legacy`,
  `private-dataset`), `skills` (e.g. `coding`, `reasoning`, `agentic`) and
  `knowledge` (e.g. `coding`, `business`, `science`). The nine
  non-deprecated Intelligence Index evaluations: `aa-briefcase`,
  `terminalbench-4-1`, `hle-diamond`, `terminal-bench-science`,
  `frontiercode-2-0`, `automationbench-aa`, `gdp-pdf`, `frontierphysics`,
  `omniscience`. Those with `knowledge` containing `coding`:
  `terminalbench-4-1`, `frontiercode-2-0`, `terminal-bench-science`.
- Capability indexes (Finance, Legal, Engineering, Strategy & Ops, …) are
  defined in the payload, but no per-model values are.

## 5. What Epoch carries

- `benchmarked_models.csv`: 1120 rows, 811 with an ECI (Epoch Capabilities
  Index). The ECI is one value per model — the same on every effort row
  (Claude Sonnet 5.5: 165.92 on max, xhigh, high, medium and low).
- One CSV per benchmark (94 files). Coding coverage is thin or old:
  Terminal-Bench external 204 rows, newest release 2026-04-23; SWE-bench
  Verified 35 rows; Aider Polyglot newest 2025-12-01; FrontierCode 51 rows.
  CursorBench (58 rows, newest 2026-12-11) is the one current coding
  benchmark with per-effort rows.
- `benchmark_metadata.csv` has `in_eci`, `scale`, `random_baseline`,
  `score_ceiling` and `superseded_by` per benchmark (two chains today, both
  FrontierMath).

## 6. Terms of use

- **AA:** the Terms of Use grant "personal, noncommercial use" (§2.1),
  forbid downloading "except as expressly stated" (§2.2 d) and list among
  prohibited conduct "using automated agents or scripts to … scrape/mine
  data from the Site" (§3.3). `robots.txt` allows all crawlers; the search
  engine exception in the ToU is limited to building search indices. The
  router fetches the GDPval page and the models leaderboard automatically
  on every scan, for every install. This is a reading of the published
  text, not legal advice.
- **Epoch:** "free to use, distribute, and reproduce provided the source
  and authors are credited" (CC BY 4.0); data from external projects keeps
  its own license.
- **BenchLM:** CC BY-NC 4.0; "Commercial use: Not permitted without a
  license".

**Owner decision (2026-12-21):** no AA account or API key; AA keeps being
scraped and the risk above is carried knowingly. Epoch stays a candidate for
the general measure only (see the score-sources plan), not a replacement.

## 7. Mechanisms that would let the reading adapt

- AA's catalog flags (`deprecated`, `attributes`, `knowledge`, `skills`)
  allow a column to be defined by a rule instead of field names, e.g.
  "coding = the non-deprecated Intelligence-Index evaluations whose
  `knowledge` contains `coding`". A Terminal-Bench 4.2 tagged the same way
  would join without a code change.
- Epoch's `superseded_by` gives a machine-readable successor chain.
- Relative group floors (plan `2026-11-24-relative-group-thresholds.md`)
  make the floors independent of the scale, so a change of the general
  measure (GDPval Elo ~−400..1870, ECI ~140..175, Intelligence Index 0..100)
  does not need new numbers.
- A generic record parser (read every `scores` entry, no per-field regex)
  plus a per-column coverage check that warns when a column empties out
  would have caught the current drift; the score-store retention keeps the
  last good values meanwhile.

## 8. Not checked

- Real responses of the AA free API (needs a key).
- Whether AA permits the router's automated fetches under some other
  arrangement (no contact made).
- LMArena's terms and per-arena coverage; Terminal-Bench hub terms.
- Source-specific identity mapping for Epoch and BenchLM (coverage above
  is a lower bound for both).
- When AA moved the capability fields off the GDPval page.

## 9. Step 0 of the capability-columns plan (measured 2026-12-21)

- **The stale profiles do not age out today.** `applyScoreStoreDiff`
  (`src/score-store-diff.ts`) treats a scrape with 0 rows as partial: nothing
  is dropped, no absence counter advances. The 47 stored profiles therefore
  stay frozen indefinitely while the extractor returns 0 — `planning` does not
  empty, it silently ranks on old data (that is exactly what the drift alarm
  is for). After a fix delivers rows, the first non-partial scrape overwrites
  the profiles of slugs on the models page and starts the absence clock for
  the rest: 25 of the 47 stored slugs are on the models page, 22 are not
  (`claude-opus-5`, `claude-fable-5-1`, `glm-5-3`, the `-xhigh` display-name
  leftovers such as `claude-opus-5-5-xhigh`, …); those leave after 30 days and
  3 non-partial scrapes.
- **Value scales** (records with a value, models page): `aa-briefcase` 0–1804
  (Elo, median 1335); `terminalbench-4-1` 0–0.73 (median 0.24);
  `frontiercode-2-0` 0–0.54 (median 0.25); `terminal-bench-science` 0–0.83
  (median 0.15); `hle-diamond` 0.03–0.80. The three coding benchmarks share a
  0–1 fraction scale with similar medians, so `max` is not dominated by one of
  them as feared.
- **Zero values exist** (`terminalbench-4-1` 41 of 189 records, `frontiercode-2-0`
  13 of 158, `aa-briefcase` 9 of 193). Whether a 0 is a measured score or a
  missing one is not known; the old extractor treated absence as the signal
  and never stored 0.
- **`omniscience` is not in the `scores` map.** It is a top-level record field
  (as is `intelligenceIndex`); the `scores` map has `omniscience-accuracy` and
  `omniscience-non-hallucination`. The `reasoning` input must be read from the
  top-level field.
