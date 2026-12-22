# AA effort variants: coverage, mechanics and what the router keeps today

Measured 2026-12-21 against the AA GDPval page of that day (the same saved
page the identity-join rounds used, 323 rows) and the AA leaderboard models
payload. Input of
[`docs/plans/2026-12-21-effort-aware-benchmark.md`](../plans/2026-12-21-effort-aware-benchmark.md).

## 1. What the page publishes

323 rows over 214 model families. The effort of a row lives ONLY in the
`displayName` suffix ("Claude Sonnet 5.5 (High, Default Fallback)"); neither
the GDPval payload nor the models payload carries a structured effort field.
Token distribution (normalized to Pi level names):

| token | rows | mapped to |
|---|---|---|
| max | 36 | `max` |
| high | 39 | `high` |
| xhigh | 27 | `xhigh` |
| low | 25 | `low` |
| medium | 22 | `medium` |
| Non-reasoning | 25 | candidate for `off` |
| Reasoning | 36 | no level (the model's only/default config, mostly single-variant families) |
| none / decoration (dates, Beta, "Based on …") | 113 | no level |

"Default Fallback" is not a level — it marks the variant AA runs as the
model's default config; the level in front of it is the real level
("(High, Default Fallback)" is `high`).

**43 families carry 2-5 effort variants.** Spread (max minus min Elo) across
those: median 285, max 652. Examples (Elo, GDPval-AA v2.1):

| family | max | xhigh | high | medium | low |
|---|---|---|---|---|---|
| Claude Opus 5.5 | 1866 | 1837 | 1710 | 1593 | 1241 |
| Claude Sonnet 5.5 | 1838 | 1745 | 1551 | 1329 | 1185 |
| Claude Haiku 5.5 | 1629 | 1524 | 1427 | 1285 | 1133 |

## 2. What the router keeps today

The extractor (`extractGdpvalRows`, src/scan-runner.ts) sorts rows by Elo
and gives the family slug to the HIGHEST variant; lower variants are counted
as `shadowed` and discarded. Score keys have no effort dimension, so every
reader — group floors (`min_gdpval`), the score sort, `/router` — credits a
model its max-effort Elo whatever the request's thinking level is. Example
gap: Sonnet 5.5 at `low` is credited 1838; the measured value is 1185
(−652).

## 3. The thinking level in Pi and the router (pi 1.10.0, verified in pi-ai dist)

- Pi levels: `off, minimal, low, medium, high, xhigh, max`. The router's
  virtual model offers all of them and passes the session's level through
  unchanged (src/virtual-model.ts `route` returns
  `thinkingLevel: request.thinkingLevel`).
- Per model, `thinkingLevelMap` maps each level to a provider value or
  `null` (unsupported). Of the 510 models in models-store.json, 319 set
  `reasoning`, 244 carry a thinkingLevelMap. Without `reasoning` a model
  supports only `off`; `xhigh`/`max` need an explicit map entry.
- `clampThinkingLevel(model, level)` (pi-ai models.js): an unsupported level
  clamps UP to the next supported one first, then down. So the router can
  compute the effective level per candidate model from the requested level.
- The group decision does NOT see the level today: `resolveGroup` /
  `applyGroupFilters` (candidate filtering by `min_gdpval`, score sorting)
  take no level parameter; the orchestrator's `ctx.resolve` likewise.

## 4. Group floors today (router-config.json at 003c90d)

`trivial` 0, `standard` 300, `code_complex` 1630, `design` 1600 — described
in AA Elo units and calibrated when the store still held hand-set builtins
and the old extractor's Low-variant values (see
[`2026-12-21-builtin-vs-aa-scale.md`](2026-12-21-builtin-vs-aa-scale.md)).
Two examples of what that means at the current measure: Sonnet 5.5 crosses
`design` 1600 only at max/xhigh (high: 1551), Opus 5.5 crosses it from high
up, Haiku 5.5 never.

## 5. Cost per effort level: not available

The models payload carries `intelligenceIndexCostPerTask` /
`intelligenceIndexTimePerTask`, `outputSpeed`, `timeToFirstToken` and prices
per model — but only for the model's DEFAULT variant (one record per model,
309 records). There is no per-effort cost or token figure in either payload.
An effort-aware cost ranking would have to measure locally (the decision log
already records per-turn usage).

## 6. Capability columns (`briefcase`, `coding`, `reasoning`)

`extractCapabilityProfiles` (Stage 2) reads the `initialModels` records of
the same GDPval page: 27 records, ONE per slug (measured on the 20:57 page;
no slug has a second record). The record's own name says which variant it
is: Max 15 (6 of them "Max, Default Fallback"), High 1, Xhigh 1, a date
token 1, no token 9. So the columns `design` (briefcase), `code_complex`
(coding) and `planning` (reasoning) rank by are mostly max-effort values,
and AA publishes no per-level values for them on this page. They only order
within a group; the gates are on GDPval.

*Superseded the same evening by §8:* the page these fields moved to (the AA
models leaderboard) does carry them per effort level. Since PR #257 the
router reads them there.

## 7. The 20:57 page: new rows, Mistral

Same day, 20:57: 333 rows (+10, none gone). The ten new rows are Claude
Opus 5.6 and Sonnet 5.6, five effort levels each, every one marked
"Default Fallback" (so the marker does not identify a single default
variant). Their spread is much flatter than the 5.5 generation:

| family | max | xhigh | high | medium | low |
|---|---|---|---|---|---|
| Claude Opus 5.6 | 1766 | 1717 | 1682 | 1655 | 1655 |
| Claude Sonnet 5.6 | 1801 | 1751 | 1709 | 1609 | 1565 |

Mistral: still the same 14 rows (Mistral Large 4 Preview 1434 the highest;
Mistral Medium 3.5 771). **No GDPval row for Mistral 5** (Flash, Nano) and
none for the released Mistral Large 4. AA's models leaderboard lists them
with an Intelligence Index (Mistral 5 Flash (Max) 36.7, Mistral 5 Nano
(Max) 33.3, Mistral Large 4 (High) 24.4) and other benchmarks, but without
a `gdpval-aa-normalized` value. Pi knows `mistral-bridge/mistral-5-0-flash`
and `mistral-bridge/mistral-5-0-nano` under AA's exact slugs, so the
identity join picks them up as soon as AA publishes GDPval rows; until then
they are unscored (score-sources plan, 2026-12-21).

## 8. Per-level values on the AA models leaderboard (measured 2026-12-21, evening)

Source: the models leaderboard page (`leaderboard_models_url`), 320 records,
217 slugs, read with the parser PR #257 shipped (`src/aa-models-page.ts`).
Each record carries `release.slug` (Pi's id form) and a `suffix` naming the
variant.

- **Suffix vocabulary → level.** `Low` 18, `Medium` 15, `High` 25, `Xhigh` 16,
  `Max` 19, each also as "…, Default Fallback" (5 each; the marker is not a
  level), `Non-reasoning` 29 (→ `off`), `Reasoning` 25 (no level), `Minimal`
  1, no suffix 139. Nine one-off suffixes are decorations, some next to a
  level token ("Max, Based on GLM-5.3", "Daybreak Blue, max", "Persistent",
  "64K Context"). The same comma-token rule as for the GDPval display names
  reads all of them.
- **Multi-level families.** 29 slugs carry ≥2 effort levels; most common
  sets: low/medium/high/xhigh/max (8), low/medium/off (2),
  low/medium/high/xhigh (2), off + all five (2).
- **Per-level coverage and spread** (families with ≥2 levels carrying the
  column; spread = max − min across levels):

  | Column | Families | Median spread | Max spread |
  |---|---|---|---|
  | gdpval (`gdpval-aa-normalized`) | 13 | 285 | 652 |
  | briefcase (`aa-briefcase`) | 24 | 305 | 620 |
  | coding (3000 × best catalog-rule evaluation) | 24 | 564 | 1636 |
  | reasoning (⅓ II + ⅓ omniscience + ⅓ 100 × hle-diamond) | 20 | 14.6 | 33.7 |

  For comparison, the GDPval page has 37 families with ≥2 level rows: it
  stays the broader per-level GDPval source; the models page is the only
  per-level source for the three capability columns.
- **Examples, low → max:** Claude Sonnet 5.5 gdpval 1185 → 1838, briefcase
  1268 → 1804, coding 606 → 1955, reasoning 21.3 → 45.2. Claude Opus 5.6
  gdpval 1655 → 1766, coding 1971 → 2329, reasoning 64.0 → 69.9 (flat).
  GPT-6.3 Astra has no GDPval value but briefcase 1168 → 1750 and coding
  1455 → 2486.
- **Since PR #257** the persisted profile takes each column's maximum across
  the variants (two columns can come from different variants). That is the
  same overestimate this research note found for GDPval in §2, now for the
  columns `code_complex`, `design` and `planning` sort and gate by.
- **`planning` gate.** `planning` has `min_score: 35` on `reasoning`
  (absolute). At `low`, Claude Sonnet 5.5 (21.3) would fail it and Claude
  Opus 5.6 (64.0) would pass; at `max` both pass.

## 9. Not checked

- Whether AA publishes a structured effort field on another endpoint.
- The AA methodology page itself (the scale anchor is cited from third-party
  sources only, see the builtin note §4).
- Whether per-model AA rows exist for every Pi level a model supports
  (spot-checked the Claude families only).

## 10. Reader audit before step (b): `slug@level` in the plain store breaks readers

Checked 2026-12-22 against `a9163af` (before any step (b) code). The plan's
claim that "no existing reader is forced to change" does not hold for the
GDPval store. `cache.gdpval_scores` / `getGdpval()` has 37 references in
`src/`. Iterating readers would see `slug@level` keys as models:

- `buildGdpvalIndex` (`src/metrics.ts:229`) builds the token-set fallback
  over every key. ADR-0038 requires that this fallback never sees an
  `@level` key.
- `getSlugCanon` and `matchSlug` over `Object.keys(scores)`
  (`src/metrics.ts:307`, `:387`) run the fuzzy slug resolution over the keys.
- `populateLlmMatches` (`src/scan-runner.ts:599–625`) sends every key to the
  classifier as a GDPval candidate.

Options for the owner:

1. **Separate level map** (recommended): the scrape writes the same cache
   with a second record, `gdpval_levels: Record<"slug@level", number>`, and
   the capability columns get their own per-level record. Only the level-aware
   lookup reads these maps, so no existing reader changes. The plain store
   keeps its meaning and its entries exactly as today. The "same scrape, same
   retention" rule still holds because both records are written in one scrape.
2. **Same map, guard every reader**: keep `slug@level` next to the plain key
   as ADR-0038 words it and filter `@` in the six sites above (plus the
   scan-sanity and self-heal counts ADR-0038 names). More surface, more
   places for a future reader to forget the filter.

Recommendation: option 1. It keeps ADR-0038's decision (the level is a
dimension of one identity, the plain key keeps its meaning) and changes only
the storage layout; the ADR text says "keys sit next to it", so the owner
confirms the layout before step (b).

**Decided 2026-12-22:** option 1, a separate record per measure
([ADR-0039](../adr/0039-effort-levels-in-separate-stores.md)).
