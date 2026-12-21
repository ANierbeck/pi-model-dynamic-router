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

## 6. Not checked

- Whether AA publishes a structured effort field on another endpoint.
- The AA methodology page itself (the scale anchor is cited from third-party
  sources only, see the builtin note §4).
- Whether per-model AA rows exist for every Pi level a model supports
  (spot-checked the Claude families only).
