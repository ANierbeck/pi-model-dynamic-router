# gdpval_builtin against the current AA measure

Measured 2026-12-21 against the AA GDPval page of that day (replayed through
the J1 extractor, 278 score keys) and `router-config.json` at `003c90d`.
Input of [`docs/plans/2026-12-21-builtin-scores-vs-current-aa.md`](../plans/2026-12-21-builtin-scores-vs-current-aa.md).

## 1. What the store held before the join fix was NOT a scale change

The restored store had `claude-sonnet-5-5` 1185.49, `claude-haiku-5-5` 1132.82
and `claude-opus-5-5` 1240.96. The same page lists exactly these numbers as the
**Low-effort** variants of those models (Sonnet 5.5 Low 1185.49, Haiku 5.5 Low
1132.82, Opus 5.5 Low 1240.96); the Max variants read 1837.82 / 1629.15 /
1866.27. So the old extractor wrote the lowest variant onto the family key
(the bug of `slugWritten`/label keys, already fixed in J1: the highest variant
owns the slug). The jump after the fix is the variant choice, not a new scale.

## 2. The 36 `gdpval_builtin` entries

| group | entries | meaning |
|---|---|---|
| AA has a row for the key | 11 | builtin overrides the AA value |
| AA has no row (local models, older Claude, Devstral, Codestral, Magistral, Gemma, Llama, Qwen) | 25 | the builtin is the only value |

For the 11 with an AA row (builtin → AA Max variant of 2026-12-21):

| key | builtin | AA now | diff |
|---|---|---|---|
| mistral-small-3-2 | 478 | −185 | −663 |
| claude-3-5-haiku | 450 | 220 | −230 |
| mistral-medium-3-5 | 933 | 771 | −162 |
| claude-sonnet-5 | 1603 | 1473 | −130 |
| claude-opus-5 | 1860 | 1734 | −126 |
| claude-fable-5 | 1747 | 1623 | −124 |
| claude-opus-5-5 | 1900 | 1866 | −34 |
| mistral-small-3-1 | 421 | 387 | −34 |
| claude-4-sonnet | 710 | 701 | −9 |
| claude-4-5-sonnet | 720 | 918 | +198 |
| glm-4-6 | 520 | 767 | +247 |

The differences range from −663 to +247 (median −124): **no uniform offset**, so
this is not one old scale that a constant could convert. The builtins are
hand-set values of different dates (the Mistral Small pair dates from the
2026-06-13 refactor commit; `claude-opus-5-5` 1900 is an owner decision of
2026-09-27). Why a given value was chosen is not recorded next to it.

## 3. Where the pins matter (group floors, `router-config.json`)

`standard` 300, `design` 1600, `code_complex` 1630.

- `claude-sonnet-5` 1603 clears `design` (1600) only because of the builtin; AA
  now 1473 does not.
- `claude-fable-5` 1747 / AA 1623 and `claude-opus-5` 1860 / 1734 stay above
  `code_complex` (1630) only for Opus.
- `mistral-small-3-2` 478 clears `standard` (300) only because of the builtin;
  AA now −185 does not (3.1: 421 / 387, clears either way).
- `claude-opus-5-5` 1900 / 1866 clears every floor either way.

## 4. About the AA scale itself (secondary sources, not read at AA)

Search results of 2026-12-21 (third-party pages quoting AA's methodology, not
verified at AA): GDPval-AA ranks by Elo from blind pairwise comparisons of
deliverables on the 220 public tasks; v2 anchored the scale so human experts
sit near 1000; v2.1 (second half of September 2026) anchors it by pinning one
reference model at exactly 1600. If that is right, a Sonnet-5-era value taken
before the switch and a value taken after are on different scales. AA's own
methodology page was not read; the page the router scrapes carries no
version marker in the rows read here.

## 5. Not checked

- Which AA scale version each builtin was taken from (no date or source is
  stored with the value).
- Whether the router should rank by the Max variant at all (AA lists 4-5 effort
  levels per model; the router uses the highest).
