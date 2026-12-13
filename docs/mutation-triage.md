# Mutation Survivor Triage Ledger

> Companion to docs/plans/2026-10-04-mutation-survivor-triage.md (Part A =
> operating model, Part B = batches). One row per undetected mutant (or
> tight line cluster); verdicts are filled batch-by-batch. New nightly
> reports are triaged against THIS ledger: a survivor already carrying a
> verdict stays parked; only new/changed entries become work items.
> The first nightly report (run 37606222840, 435 undetected) is fully triaged
> in "Nightly R1 (2026-10-07)", the re-measure (run 37764383801, 132
> undetected) in "Nightly R2 (2026-10-08)"; the Phase 2 scope extension has
> a LOCAL first report (2026-10-08, 743 undetected) in "Nightly R3
> (2026-10-08)" — all near the end of this file. New reports start with
> `scripts/mutation-carryover.ts` (see the R2 Method).


## Verdicts

- **REAL GAP** -> red-first test (AGENTS.md §4)
- **EQUIVALENT** -> behavior-identical; parked with rationale
- **DEFENSIVE/FAILOPEN** -> documented error path; parked
- **DEAD CODE** -> remove (§7)
- **UNTRIAGED** -> not yet classified (default)

## Baseline: report #1 (2026-10-04, 125.5 min, decision core)

| File | Score | Killed | Survived | NoCoverage |
|---|---|---|---|---|
| src/metrics.ts | 55.7% | 389 | 219 | 91 |
| src/routing.ts | 57.0% | 553 | 249 | 169 |
| **total** | **56.4%** | **942** | **468** | **260** |

## Open hotspots (from the triage plan, Part B)

| Cluster | Undetected | Batch |
|---|---|---|
| routing.ts:600-760 (cost window / cooldown) | 119 | Batch 1 (Task 2) |
| metrics.ts:900-1000 (pricing lookup) | 64 | Batch 2 (Task 3) |
| metrics.ts:100-350 (model-map / alias index) | 74 | Batch 3 (Task 4) |
| routing.ts:1000-1100 | 68 | Batch 3/5 |
| No-coverage clusters (by function) | see below | Task 5 |


## HOTSPOT routing.ts:600-760 (119 undetected) — ✅ TRIAGED (Batch 1, 2026-10-05)

> Line numbers refer to the tree the nightly ran on (pre-Batch-1); the
> dead-code deletions below shift lines for the NEXT nightly.
> Red-first evidence: 26 representative mutants were applied and observed
> RED against `test/sort-by-methods.test.ts` before landing (per AGENTS.md §4).
> Verdicts: TESTED = real gap, closed by a new regression test (red verified);
> EQUIVALENT = semantically indistinguishable, ledger rationale below;
> DEAD CODE / REDUNDANT = removed from `src/routing.ts`.

| line | mutator | status | verdict | rationale |
|---|---|---|---|---|
| 602 | BooleanLiteral / ConditionalExpression ×2 | Survived | TESTED ('true') / EQUIVALENT ('false') | 'true' (never filter) killed by filterByBudget wrapper test; 'false' passes `budget_cache: undefined` → hasBudget returns conservative-true → identical result (defensive guard) |
| 603 | ObjectLiteral | Survived | EQUIVALENT | `{}` ctx → hasBudget with undefined cache → all pass — same as the guard's early return |
| 612 | MethodExpression | Survived | TESTED | filterAvailable with a limited ref — killed |
| 618–623 | (all, filterByQualityPct) | NoCoverage ×21 | DEAD CODE | zero callers anywhere (ADR-0023 replicated the gate inline in applyGroupFilters); method deleted |
| 629–631 | (all, filterByQualityMin) | NoCoverage ×14 | DEAD CODE | zero callers anywhere; method deleted |
| 643–647, 651–652 | dispatch + sort bodies | Survived/NoCoverage | TESTED | min_latency / max_throughput / min_cost / max_gdpval order assertions through the public dispatch (bodies had NoCoverage) — red verified |
| 653 | ConditionalExpression ('best' → true) | Survived | TESTED | roundrobin/unknown-method order-preservation test — a 'true' best-branch would score-sort them |
| 666 | ConditionalExpression ×2 ('w > 0' → true / 'w >= 0') | Survived | TESTED | window-OFF + tied-top-scores test: no cost-based reordering when the window is disabled — red verified |
| 668 | EqualityOperator (>= floor → >) | Survived | TESTED | exact-floor boundary test (w=0.5 → FP-exact floor; boundary candidate stays in the pool) — red verified |
| 669 | ConditionalExpression (pool < 2 → false) | Survived | EQUIVALENT | single-element pool: `[...pool, ...rest]` is identical to `sorted` — empirically green under mutation |
| 676 | ×5 (both-unknown guard + gdpval diff) | Survived/NoCoverage | TESTED | mixed known/unknown pool: &&→|| and gdpval −→+ both red verified |
| 677 | ConditionalExpression + StringLiteral | Survived | EQUIVALENT | the symmetric `costB === 'unknown' → -1` branch plus NaN-evaluates-false sort semantics enforce known-before-unknown in every comparison direction (insertion AND merge paths) — unkillable through the public API on V8 |
| 678 | ×3 (incl. NoCoverage −1 → +1) | Survived/NoCoverage | TESTED | unknown-cost score leader must go to the pool END — red verified |
| 679 | ArithmeticOperator (costA − costB → +) | Survived | TESTED | pool cost-order test — red verified |
| 688 | ×4 (billing_preference dispatch) | Survived | TESTED | dispatch test (free before payg) + the 'true' variant killed by the method-order tests |
| 689 | ×5 (roundrobin branch) | Survived | REDUNDANT | `if (method === 'roundrobin') return s;` followed by `return s;` — behaviorally identical; branch removed, fall-through documented |
| 712 | ×4 (strictRank nested conditionals) | Survived | TESTED | 4-tier strict_local fixture with cost/gdpval ANTI-correlated to rank — all four variants red verified (cost tiebreaks can no longer mask rank changes; sub fixture carries a real post-discount cost ABOVE the payg fixture) |
| 720 | ×5 (localBeforePaygRank) | Survived | TESTED ×3 / EQUIVALENT ×2 | `() => undefined`, t0→true, t1→true killed by the same anti-correlated 4-tier fixture; t2→false/true EQUIVALENT: local-vs-payg ties fall to cost and local effCost is invariantly 0 < any payg cost — the tiebreak reproduces the rank order |
| 730, 732 | CaseStatement variants | Survived | EQUIVALENT | Stryker CaseStatement replacement text is identical to the original — vacuous by construction |
| 743 | ×4 (ta === 1 gate) | Survived | TESTED | subscription-pair limit-pressure test (lower pressure BEFORE gdpval) + free-pair test (limitSecs must NOT leak outside tier 1) — 'false' and 'true' both red verified |
| 746 | ×2 (pa − pb) | Survived/NoCoverage | TESTED | sign-flip red verified |
| 751–754 | unknown-cost guard + ordering | Survived/NoCoverage | TESTED | unknown to END, both-unknown → gdpval DESC tiebreak; guard → false red verified |

**Batch 1 outcome (119 undetected):** 35 DEAD CODE + 5 REDUNDANT removed
(`filterByQualityPct`, `filterByQualityMin`, roundrobin branch); ~66 closed by
24 new regression tests in `test/sort-by-methods.test.ts` (red-first verified);
~13 EQUIVALENT with documented rationale. Fixture lesson recorded: billing-tier
fixtures must ANTI-correlate cost and gdpval with the expected rank, and ref
slugs must not collide with `gdpval_builtin` keys (the slug resolver's
token/substring matching silently remaps gdpval — two mutants initially
survived because of exactly that collision).

## HOTSPOT metrics.ts:900-1000 (64 undetected) — ✅ TRIAGED (Batch 2, 2026-10-05)

> Line numbers refer to the tree the nightly ran on. Red-first evidence:
> 10 representative mutants applied and observed RED against
> `test/pricing-lookup-chain.test.ts` (11 tests) before landing.

| line | mutator | status | verdict | rationale |
|---|---|---|---|---|
| 901 | `!modelRegistry` → false | Survived | EQUIVALENT | registryCost is wrapped in try/catch → TypeError → null, identical to the guard's early null (defensive) |
| 908 | `!model` → true | Survived | TESTED | alias retry would OVERWRITE a primary registration with an alias miss — primary-wins test red verified |
| 909–910 | optional-chaining / `aliasProvider` truthiness | Survived | EQUIVALENT | non-optional access on a PROVIDER_MAP-miss crashes into the same try/catch null; truthy-alias path is unchanged (defensive) |
| 912 | `!model?.cost` variants | Survived | EQUIVALENT | destructure of null/undefined → TypeError → catch → null (defensive) |
| 914 | typeof guards | Survived | TESTED | registered model with STRING costs must fall through to the next stage, not return the sentinel — red verified |
| 919 | `input === 0 && output === 0` variants | Survived | TESTED | half-zero price {0, 5} is a REAL price — only {0,0} means free; red verified |
| 921 | catch block → {} | NoCoverage | EQUIVALENT | missing return yields undefined ≡ null for every caller (falsy) |
| 945–950 | metrics-cost gate / block / ObjectLiteral | Survived | TESTED | configured cost_per_m wins over the pricing cache; `{ input: cost, output: cost }` shape asserted — red verified (4 tests failed under one mutant) |
| 947 | `cost === 'unknown'` → false | Survived | EQUIVALENT | REDUNDANT GATE: the generic `return { input: cost, output: cost }` produces the identical sentinel object for cost='unknown' — behaviorally indistinguishable |
| 948 | unknown-sentinel literals | NoCoverage | TESTED | covered by the 'unknown' cost_per_m test |
| 957–967 | zero-price guard + free-detection | Survived/NoCoverage | TESTED | {0,0} + discovered-free → {0,0}; {0,0} + undiscovered + NO free_models list → 'unknown' (the `?? []` default is exercised); free-detection → true and `??` → `&&` both red verified |
| 975–978 | backfill loop (free-tier skip, norm match, slash handling) | Survived/NoCoverage | TESTED | free-tier entries skipped, paid same-model entry found via norm() across a slash+case difference — red verified |
| 982–984 | provider-cost fallback | Survived/NoCoverage | TESTED | step-4 estimate {9,9} asserted — red verified |

**Batch 2 outcome (64 undetected):** ~44 closed by 11 new regression tests
(red-first: 10 representative mutants observed RED), ~20 EQUIVALENT with
documented rationale (mostly the defensive try/catch cluster of
`registryCost`), 0 dead code — the chain's stages are all live.

## HOTSPOT metrics.ts:100-350 (74 undetected) — ✅ TRIAGED (Batch 3, 2026-10-05)

> Red-first evidence: 18 representative mutants applied and observed RED
> against `test/slug-resolution.test.ts` (14 tests) before landing. The
> private `aliasesFor()` is observed through the public `lookupPrice`
> registry-alias retry — its only production consumer.

| area | mutants | verdict | rationale |
|---|---|---|---|
| L107–110 setModelMap version counter (`++` → `--`) | 1 | EQUIVALENT → **CORRECTED (Nightly R1): TESTED** | only consumed via `!==` staleness checks; a SINGLE decrement is harmless, but decrement + one correct increment returns to the build-time version and serves a stale alias index — killed by the round-trip tests in `metrics-decision-core-r1` |
| L128–130 stripProvider (`i === -1` variants) | 2 | EQUIVALENT | slash-less refs return `ref` under every variant: slice(0, -1) never names a known provider, and `ref.slice(i + 1)` with i = -1 is the whole ref |
| L141–147 mapLookup (exact gate, wildcard loop) | 5 | TESTED | exact-beats-wildcard and prefix semantics asserted on the STRIPPED id; in-map → 'true', startsWith → false/endsWith all red verified |
| L165 alias-index version init | 1 | EQUIVALENT | shadowed by the `=== null` staleness check (aliasesFor early-returns), so the cached init value is never consulted directly |
| L167–177 buildModelMapAliasIndex (skip guard, group accumulation, seed) | ~7 | TESTED ×2 / EQUIVALENT ×5 | slash-key exclusion verified with a registry that WOULD answer a slash-containing id (deepseek-ai/V3-style ids are real); 3-key group proves accumulation (2-key fixtures are self-filtering and mask it). `slug == null` part of the skip guard: null-slug groups are never queried (aliasesFor early-returns) — EQUIVALENT. Seed `[]` mutant: `[]` is TRUTHY, the next sibling pushes into it and the accumulation self-heals — EQUIVALENT |
| L188–194 aliasesFor (staleness, self-filter) | ~9 | TESTED ×1 / EQUIVALENT ×8 | `||` → `&&` staleness kills via model-map change mid-file (stale index served old aliases). `=== null` → 'true' rebuilds every call — same results (perf only). Self-filter variants: retrying the already-missed primary id is a harmless extra miss — EQUIVALENT |
| L200–206 buildGdpvalIndex (token key, sort, max) | 13 | TESTED | synonym slug resolves through the token-set index; max-score selection verified in BOTH insertion orders (kills first-wins AND last-wins); build-side sort drop verified (query side keeps sorting → key mismatch) |
| L249–253 splatVersionRuns (regex, join) | 10 | TESTED | same-score twins collapse to ONE dedup identity; join/regex variants red verified. Remaining regex-variant pairs (e.g. `^\d{2,}$` vs `^\d{2,}`) are indistinguishable for realistic digit-run segments — EQUIVALENT |
| L277–283 getSlugCanon (score cache, twin conditions) | 13 | TESTED ×2 / EQUIVALENT ×11 | different-score twins stay DISTINCT (kills `===` → `!==` and the `&&` → `\|\|` leak). `slugCanonScores !== scores` → 'true' rebuilds idempotently — EQUIVALENT. `twin !== key` → 'true' maps digit-run-less keys to themselves — harmless identity |
| L292–299/318–321 resolveSlug self-heal (version counters, `.some`) | 4 | TESTED ×3 / EQUIVALENT ×1 | partial-wipe heal asserted (`.some` → `.every` red verified — the 13/148 scoring-collapse class). Version `++` → `--` was ledgered EQUIVALENT — **CORRECTED (Nightly R1): TESTED**: these are the L315/L337 sites; decrement + one correct increment returns to the build-time version and serves a stale token index (round-trip tests in `metrics-decision-core-r1`). `missingBuiltin` → 'true': heal is idempotent — EQUIVALENT |
| L330 explicit-exclusion early return | 1 | EQUIVALENT | REDUNDANT GUARD: the next line `if (mapped !== undefined) return mapped` returns the same null (`null !== undefined` is true) — the early return is documentation, not behavior |
| L335 empty-gdpval ternary | 2 | EQUIVALENT | check-1 (empty → restore from cache.gdpval_scores) repopulates gdpval before this line can see an empty-but-cache-backed state; without cache scores both sides are `{}` |
| L346–347 cached LLM matches | 8 | TESTED | cached duplicate spellings are CANONICALIZED (kills gate → false, `??` → `&&`); non-string cache entries are type-checked away (kills `&&` → `\|\|`, typeof → true). Optional-chaining crash on missing cache ≡ undefined — EQUIVALENT |

**Batch 3 outcome (74 undetected):** ~34 closed by 14 new regression tests
(red-first: 18 representative mutants observed RED), ~38 EQUIVALENT with
documented rationale — this region is defensive/version-counter heavy, and
three of its "obvious" guards turned out to be genuinely redundant (the two
resolveSlug version-counter mutants were re-tested by the Nightly R1
round-trip tests, see the corrected row above)
(L330 double-guard, L177 truthy-seed self-heal, L335 unreachable-else).
No dead code: every resolver stage is live.

## HOTSPOT routing.ts:1000-1100 (68 undetected) — ✅ TRIAGED (Batch 4, 2026-10-05)

> Almost the entire region was NoCoverage: resolveGroup's dispatch and
> detectGroup's head had never been driven end-to-end through the public
> `Router.resolve()` / `detectGroup()`. Red-first evidence: 16 representative
> mutants applied and observed RED against `test/resolve-group-dispatch.test.ts`
> (8 tests) before landing.

| area | mutants | verdict | rationale |
|---|---|---|---|
| L1024–1025 explicit models list | 2 | TESTED | models list INTERSECTS with discovered refs (undiscovered entries drop out); gate → false and filter-drop both red verified |
| L1060 `score_by ?? 'gdpval'` → '' | 1 | EQUIVALENT | calculateScore treats '' like any absent/legacy taskType — global gdpval either way |
| L1061 tiered dispatch | 5 | TESTED | 'best' must NOT fall into the tiered branch (best-order vs billing-order differ on the fixture) — gate → true red verified (4 tests failed) |
| L1064–1067 pipeline steps + top_k | 13 | TESTED / EQUIVALENT-partial | pipeline gate + per-step top_k truncation red verified; `&&` → `\|\|` and `<` → `<=` variants are content-preserving (slice(0, top_k) with top_k ≥ length yields the same array) |
| L1069–1072 roundrobin rotation | 15 | TESTED ×4 | `%` → `*` and rotation-array mutants red verified via three successive resolves; counter `i + 1` → `i - 1` was ledgered EQUIVALENT — **CORRECTED (Nightly R1): TESTED**: the second pick becomes the LAST element for 3+ candidates (two-model fixtures cannot tell), killed by `display-dispatch` |
| L1073–1075 min_cost_if_all_priced branch | 13 | REDUNDANT (removed) / TESTED | the explicit branch is behaviorally identical to the generic else (`sortBy(c, g.method, name)` dispatches the same) — 'false' mutant empirically green, branch REMOVED per AGENTS.md §7 with a comment; the 'true' mutant (everything min-cost) red verified via the best-group test; group top_k red verified |
| L1078 generic top_k | 9 | TESTED | truncation on the else-branch red verified |
| L1090–1091 activeGroup pinning | 3 | TESTED | both → false (pin lost) and → true (always pin, even null) red verified |
| L1097–1099 detectGroup threshold list | 11 | TESTED | dynamic-group exclusion + highest-min_gdpval-first ordering red verified with a config whose OBJECT order is deliberately wrong (only the sort produces the right answer) |

**Batch 4 outcome (68 undetected):** ~49 closed by 8 new end-to-end regression
tests (red-first: 16 representative mutants observed RED), 1 redundant branch
removed, ~18 EQUIVALENT with documented rationale (content-preserving slice
variants, the negative-modulo rotation, the '' taskType).

## REST metrics.ts (172 undetected)

| line | mutator | status | verdict | rationale |
|---|---|---|---|---|
| 52 | ArrayDeclaration | Survived | UNTRIAGED | |
| 57 | UnaryOperator | Survived | UNTRIAGED | |
| 62 | BlockStatement | Survived | UNTRIAGED | |
| 63 | StringLiteral | Survived | UNTRIAGED | |
| 64 | BlockStatement | Survived | UNTRIAGED | |
| 67 | ArrayDeclaration | Survived | UNTRIAGED | |
| 68 | BlockStatement | Survived | UNTRIAGED | |
| 69 | ConditionalExpression ×4 | Survived | UNTRIAGED | |
| 69 | EqualityOperator ×2 | Survived | UNTRIAGED | |
| 69 | LogicalOperator | Survived | UNTRIAGED | |
| 69 | StringLiteral | Survived | UNTRIAGED | |
| 70 | BlockStatement | Survived | UNTRIAGED | |
| 70 | ConditionalExpression ×2 | Survived | UNTRIAGED | |
| 70 | MethodExpression | Survived | UNTRIAGED | |
| 70 | StringLiteral | Survived | UNTRIAGED | |
| 71 | ArrayDeclaration | Survived | UNTRIAGED | |
| 71 | MethodExpression | Survived | UNTRIAGED | |
| 72 | BlockStatement | Survived | UNTRIAGED | |
| 77 | ArithmeticOperator | Survived | UNTRIAGED | |
| 77 | ArrowFunction | Survived | UNTRIAGED | |
| 77 | MethodExpression | Survived | UNTRIAGED | |
| 79 | BlockStatement | NoCoverage | UNTRIAGED | |
| 84 | StringLiteral | NoCoverage | UNTRIAGED | |
| 86 | ArrayDeclaration | NoCoverage | UNTRIAGED | |
| 87 | UpdateOperator | NoCoverage | UNTRIAGED | |
| 96 | UpdateOperator | Survived | UNTRIAGED | |
| 355 | ConditionalExpression ×4 | Survived | UNTRIAGED | |
| 355 | EqualityOperator ×2 | Survived | UNTRIAGED | |
| 355 | LogicalOperator | Survived | UNTRIAGED | |
| 377 | ConditionalExpression | Survived | UNTRIAGED | |
| 381 | ConditionalExpression | Survived | UNTRIAGED | |
| 386 | ArrayDeclaration | Survived | UNTRIAGED | |
| 386 | MethodExpression | Survived | UNTRIAGED | |
| 386 | StringLiteral | Survived | UNTRIAGED | |
| 393 | ObjectLiteral | Survived | UNTRIAGED | |
| 425 | ConditionalExpression ×2 | Survived | UNTRIAGED | |
| 425 | EqualityOperator | Survived | UNTRIAGED | |
| 425 | LogicalOperator | Survived | UNTRIAGED | |
| 428 | OptionalChaining | Survived | UNTRIAGED | |
| 429 | ConditionalExpression | Survived | UNTRIAGED | |
| 438 | ArrayDeclaration | Survived | UNTRIAGED | |
| 509 | BlockStatement | Survived | UNTRIAGED | |
| 518 | BlockStatement | Survived | UNTRIAGED | |
| 518 | ConditionalExpression ×2 | Survived | UNTRIAGED | |
| 522 | CallExpression | Survived | UNTRIAGED | |
| 523 | UpdateOperator | Survived | UNTRIAGED | |
| 536 | ConditionalExpression | Survived | UNTRIAGED | |
| 539 | ConditionalExpression | Survived | UNTRIAGED | |
| 544 | ConditionalExpression | Survived | UNTRIAGED | |
| 548 | UpdateOperator | Survived | UNTRIAGED | |
| 574 | ConditionalExpression | Survived | UNTRIAGED | |
| 582 | BlockStatement | NoCoverage | UNTRIAGED | |
| 618 | BlockStatement | Survived | UNTRIAGED | |
| 618 | ConditionalExpression | Survived | UNTRIAGED | |
| 628 | ArrayDeclaration | Survived | UNTRIAGED | |
| 628 | ArrowFunction | Survived | UNTRIAGED | |
| 628 | ConditionalExpression | Survived | UNTRIAGED | |
| 628 | StringLiteral | Survived | UNTRIAGED | |
| 629 | BlockStatement | Survived | UNTRIAGED | |
| 629 | ConditionalExpression | Survived | UNTRIAGED | |
| 647 | BlockStatement | Survived | UNTRIAGED | |
| 647 | ConditionalExpression | Survived | UNTRIAGED | |
| 660 | BlockStatement | Survived | UNTRIAGED | |
| 660 | ConditionalExpression ×3 | Survived | UNTRIAGED | |
| 660 | LogicalOperator | Survived | UNTRIAGED | |
| 660 | StringLiteral | Survived | UNTRIAGED | |
| 681 | LogicalOperator | Survived | UNTRIAGED | |
| 682 | LogicalOperator | Survived | UNTRIAGED | |
| 691 | BlockStatement | NoCoverage | UNTRIAGED | |
| 694 | ArithmeticOperator ×4 | NoCoverage | UNTRIAGED | |
| 695 | BlockStatement | NoCoverage | UNTRIAGED | |
| 695 | ConditionalExpression ×4 | NoCoverage | UNTRIAGED | |
| 695 | EqualityOperator ×4 | NoCoverage | UNTRIAGED | |
| 695 | LogicalOperator | NoCoverage | UNTRIAGED | |
| 696 | ArithmeticOperator ×6 | NoCoverage | UNTRIAGED | |
| 697 | BooleanLiteral | NoCoverage | UNTRIAGED | |
| 697 | ConditionalExpression ×2 | NoCoverage | UNTRIAGED | |
| 737 | ConditionalExpression | Survived | UNTRIAGED | |
| 776 | BlockStatement | Survived | UNTRIAGED | |
| 776 | ConditionalExpression | Survived | UNTRIAGED | |
| 778 | BooleanLiteral | Survived | UNTRIAGED | |
| 778 | ConditionalExpression | Survived | UNTRIAGED | |
| 779 | MethodExpression | Survived | UNTRIAGED | |
| 779 | StringLiteral ×3 | Survived | UNTRIAGED | |
| 780 | BooleanLiteral | NoCoverage | UNTRIAGED | |
| 780 | ConditionalExpression | Survived | UNTRIAGED | |
| 781 | BooleanLiteral | NoCoverage | UNTRIAGED | |
| 781 | ConditionalExpression | Survived | UNTRIAGED | |
| 781 | StringLiteral | Survived | UNTRIAGED | |
| 784 | ArrayDeclaration | Survived | UNTRIAGED | |
| 807 | StringLiteral | Survived | UNTRIAGED | |
| 818 | ConditionalExpression ×2 | Survived | UNTRIAGED | |
| 819 | MethodExpression | NoCoverage | UNTRIAGED | |
| 819 | StringLiteral ×3 | NoCoverage | UNTRIAGED | |
| 820 | ConditionalExpression ×2 | NoCoverage | UNTRIAGED | |
| 821 | ConditionalExpression ×2 | NoCoverage | UNTRIAGED | |
| 821 | StringLiteral | NoCoverage | UNTRIAGED | |
| 823 | ArrayDeclaration | NoCoverage | UNTRIAGED | |
| 880 | LogicalOperator | Survived | UNTRIAGED | |
| 880 | StringLiteral | Survived | UNTRIAGED | |
| 891 | ConditionalExpression ×2 | Survived | UNTRIAGED | |
| 1014 | ConditionalExpression | Survived | UNTRIAGED | |
| 1017 | BlockStatement | NoCoverage | UNTRIAGED | |
| 1017 | ConditionalExpression ×2 | Survived | UNTRIAGED | |
| 1017 | EqualityOperator | Survived | UNTRIAGED | |
| 1019 | BlockStatement | NoCoverage | UNTRIAGED | |
| 1019 | ConditionalExpression ×2 | NoCoverage | UNTRIAGED | |
| 1020 | BlockStatement | NoCoverage | UNTRIAGED | |
| 1020 | ConditionalExpression ×4 | NoCoverage | UNTRIAGED | |
| 1020 | EqualityOperator ×2 | NoCoverage | UNTRIAGED | |
| 1020 | LogicalOperator | NoCoverage | UNTRIAGED | |
| 1020 | StringLiteral ×2 | NoCoverage | UNTRIAGED | |
| 1021 | StringLiteral | NoCoverage | UNTRIAGED | |
| 1028 | BlockStatement | NoCoverage | UNTRIAGED | |
| 1028 | ConditionalExpression | Survived | UNTRIAGED | |
| 1031 | ConditionalExpression ×2 | NoCoverage | UNTRIAGED | |
| 1031 | OptionalChaining | NoCoverage | UNTRIAGED | |
| 1034 | OptionalChaining ×2 | NoCoverage | UNTRIAGED | |
| 1035 | BlockStatement | NoCoverage | UNTRIAGED | |
| 1035 | ConditionalExpression ×2 | NoCoverage | UNTRIAGED | |
| 1035 | EqualityOperator | NoCoverage | UNTRIAGED | |
| 1053 | ArithmeticOperator | Survived | UNTRIAGED | |
| 1070 | ArrayDeclaration | NoCoverage | UNTRIAGED | |
| 1071 | EqualityOperator | Survived | UNTRIAGED | |
| 1081 | ArrayDeclaration | NoCoverage | UNTRIAGED | |
| 1082 | EqualityOperator | Survived | UNTRIAGED | |

## REST routing.ts (231 undetected)

| line | mutator | status | verdict | rationale |
|---|---|---|---|---|
| 48 | BooleanLiteral | Survived | UNTRIAGED | |
| 49 | LogicalOperator | Survived | UNTRIAGED | |
| 69 | BooleanLiteral | Survived | UNTRIAGED | |
| 69 | ConditionalExpression | Survived | UNTRIAGED | |
| 88 | BlockStatement | Survived | UNTRIAGED | |
| 89 | OptionalChaining | Survived | UNTRIAGED | |
| 89 | StringLiteral | Survived | UNTRIAGED | |
| 98 | OptionalChaining | Survived | UNTRIAGED | |
| 115 | BlockStatement | Survived | UNTRIAGED | |
| 116 | StringLiteral | Survived | UNTRIAGED | |
| 117 | OptionalChaining | Survived | UNTRIAGED | |
| 118 | ConditionalExpression | Survived | UNTRIAGED | |
| 119 | ArithmeticOperator | Survived | UNTRIAGED | |
| 119 | MethodExpression | Survived | UNTRIAGED | |
| 120 | ConditionalExpression | Survived | UNTRIAGED | |
| 120 | LogicalOperator | Survived | UNTRIAGED | |
| 133 | ConditionalExpression | Survived | UNTRIAGED | |
| 133 | LogicalOperator | Survived | UNTRIAGED | |
| 135 | BooleanLiteral | NoCoverage | UNTRIAGED | |
| 135 | ConditionalExpression | NoCoverage | UNTRIAGED | |
| 135 | ConditionalExpression ×2 | Survived | UNTRIAGED | |
| 135 | EqualityOperator | NoCoverage | UNTRIAGED | |
| 135 | EqualityOperator | Survived | UNTRIAGED | |
| 214 | BooleanLiteral | Survived | UNTRIAGED | |
| 239 | LogicalOperator | Survived | UNTRIAGED | |
| 257 | ConditionalExpression | Survived | UNTRIAGED | |
| 258 | ConditionalExpression | Survived | UNTRIAGED | |
| 258 | EqualityOperator | Survived | UNTRIAGED | |
| 259 | BlockStatement | NoCoverage | UNTRIAGED | |
| 259 | ConditionalExpression | NoCoverage | UNTRIAGED | |
| 259 | ConditionalExpression ×2 | Survived | UNTRIAGED | |
| 259 | EqualityOperator ×2 | NoCoverage | UNTRIAGED | |
| 259 | EqualityOperator | Survived | UNTRIAGED | |
| 259 | LogicalOperator | Survived | UNTRIAGED | |
| 263 | ArrowFunction ×2 | NoCoverage | UNTRIAGED | |
| 263 | ConditionalExpression ×2 | NoCoverage | UNTRIAGED | |
| 263 | EqualityOperator | NoCoverage | UNTRIAGED | |
| 263 | MethodExpression | NoCoverage | UNTRIAGED | |
| 264 | BlockStatement | NoCoverage | UNTRIAGED | |
| 264 | ConditionalExpression ×2 | NoCoverage | UNTRIAGED | |
| 265 | MethodExpression | NoCoverage | UNTRIAGED | |
| 266 | ArithmeticOperator ×2 | NoCoverage | UNTRIAGED | |
| 267 | BlockStatement | NoCoverage | UNTRIAGED | |
| 267 | ConditionalExpression ×4 | NoCoverage | UNTRIAGED | |
| 267 | EqualityOperator ×3 | NoCoverage | UNTRIAGED | |
| 267 | LogicalOperator | NoCoverage | UNTRIAGED | |
| 267 | MethodExpression | NoCoverage | UNTRIAGED | |
| 275 | ConditionalExpression | Survived | UNTRIAGED | |
| 276 | ConditionalExpression | Survived | UNTRIAGED | |
| 276 | EqualityOperator | Survived | UNTRIAGED | |
| 287 | ConditionalExpression | Survived | UNTRIAGED | |
| 289 | ConditionalExpression | Survived | UNTRIAGED | |
| 289 | StringLiteral | Survived | UNTRIAGED | |
| 290 | EqualityOperator | Survived | UNTRIAGED | |
| 301 | ConditionalExpression ×2 | Survived | UNTRIAGED | |
| 301 | StringLiteral | Survived | UNTRIAGED | |
| 302 | EqualityOperator | Survived | UNTRIAGED | |
| 309 | ConditionalExpression | Survived | UNTRIAGED | |
| 312 | ConditionalExpression | Survived | UNTRIAGED | |
| 312 | EqualityOperator | Survived | UNTRIAGED | |
| 325 | ArrayDeclaration | Survived | UNTRIAGED | |
| 326 | StringLiteral ×8 | Survived | UNTRIAGED | |
| 351 | OptionalChaining | Survived | UNTRIAGED | |
| 360 | EqualityOperator | Survived | UNTRIAGED | |
| 380 | ConditionalExpression | Survived | UNTRIAGED | |
| 380 | UnaryOperator | Survived | UNTRIAGED | |
| 422 | ConditionalExpression ×3 | Survived | UNTRIAGED | |
| 422 | EqualityOperator | Survived | UNTRIAGED | |
| 422 | LogicalOperator | Survived | UNTRIAGED | |
| 435 | ConditionalExpression | Survived | UNTRIAGED | |
| 449 | ConditionalExpression | Survived | UNTRIAGED | |
| 463 | ConditionalExpression ×3 | Survived | UNTRIAGED | |
| 463 | EqualityOperator | Survived | UNTRIAGED | |
| 463 | LogicalOperator | Survived | UNTRIAGED | |
| 481 | ConditionalExpression ×3 | Survived | UNTRIAGED | |
| 481 | EqualityOperator ×2 | Survived | UNTRIAGED | |
| 481 | LogicalOperator | Survived | UNTRIAGED | |
| 520 | ConditionalExpression | Survived | UNTRIAGED | |
| 546 | LogicalOperator | Survived | UNTRIAGED | |
| 585 | ConditionalExpression | Survived | UNTRIAGED | |
| 773 | BlockStatement | NoCoverage | UNTRIAGED | |
| 773 | ConditionalExpression | Survived | UNTRIAGED | |
| 773 | StringLiteral ×2 | Survived | UNTRIAGED | |
| 774 | ArithmeticOperator | NoCoverage | UNTRIAGED | |
| 776 | ConditionalExpression | Survived | UNTRIAGED | |
| 776 | StringLiteral | Survived | UNTRIAGED | |
| 777 | ConditionalExpression | Survived | UNTRIAGED | |
| 843 | ConditionalExpression | Survived | UNTRIAGED | |
| 843 | StringLiteral | Survived | UNTRIAGED | |
| 847 | ConditionalExpression | Survived | UNTRIAGED | |
| 850 | ArrayDeclaration | Survived | UNTRIAGED | |
| 850 | BlockStatement | Survived | UNTRIAGED | |
| 852 | BooleanLiteral | Survived | UNTRIAGED | |
| 852 | ConditionalExpression ×2 | Survived | UNTRIAGED | |
| 854 | ConditionalExpression ×2 | Survived | UNTRIAGED | |
| 890 | ConditionalExpression | Survived | UNTRIAGED | |
| 890 | UnaryOperator | Survived | UNTRIAGED | |
| 891 | CallExpression | Survived | UNTRIAGED | |
| 931 | LogicalOperator | Survived | UNTRIAGED | |
| 962 | LogicalOperator | Survived | UNTRIAGED | |
| 963 | LogicalOperator | Survived | UNTRIAGED | |
| 966 | EqualityOperator | Survived | UNTRIAGED | |
| 980 | ConditionalExpression ×2 | Survived | UNTRIAGED | |
| 980 | Regex | Survived | UNTRIAGED | |
| 982 | ConditionalExpression ×2 | Survived | UNTRIAGED | |
| 982 | Regex ×7 | Survived | UNTRIAGED | |
| 984 | ConditionalExpression ×2 | Survived | UNTRIAGED | |
| 984 | Regex ×2 | Survived | UNTRIAGED | |
| 1101 | BlockStatement | NoCoverage | UNTRIAGED | |
| 1101 | ConditionalExpression ×2 | NoCoverage | UNTRIAGED | |
| 1101 | EqualityOperator | NoCoverage | UNTRIAGED | |
| 1102 | BlockStatement | NoCoverage | UNTRIAGED | |
| 1103 | LogicalOperator | NoCoverage | UNTRIAGED | |
| 1104 | BlockStatement | NoCoverage | UNTRIAGED | |
| 1104 | ConditionalExpression ×2 | NoCoverage | UNTRIAGED | |
| 1104 | EqualityOperator ×2 | NoCoverage | UNTRIAGED | |
| 1111 | ArrayDeclaration | NoCoverage | UNTRIAGED | |
| 1111 | BlockStatement | NoCoverage | UNTRIAGED | |
| 1111 | StringLiteral ×5 | NoCoverage | UNTRIAGED | |
| 1113 | BlockStatement | NoCoverage | UNTRIAGED | |
| 1113 | ConditionalExpression ×5 | NoCoverage | UNTRIAGED | |
| 1113 | EqualityOperator ×2 | NoCoverage | UNTRIAGED | |
| 1113 | LogicalOperator ×2 | NoCoverage | UNTRIAGED | |
| 1130 | BlockStatement | Survived | UNTRIAGED | |
| 1183 | ArrayDeclaration | NoCoverage | UNTRIAGED | |
| 1183 | ConditionalExpression | Survived | UNTRIAGED | |
| 1183 | ObjectLiteral | NoCoverage | UNTRIAGED | |
| 1184 | ArrayDeclaration | Survived | UNTRIAGED | |
| 1184 | ConditionalExpression | Survived | UNTRIAGED | |
| 1184 | ObjectLiteral | Survived | UNTRIAGED | |
| 1184 | StringLiteral | Survived | UNTRIAGED | |
| 1196 | BooleanLiteral | Survived | UNTRIAGED | |
| 1198 | BlockStatement | Survived | UNTRIAGED | |
| 1198 | ConditionalExpression | Survived | UNTRIAGED | |
| 1198 | StringLiteral | Survived | UNTRIAGED | |
| 1202 | LogicalOperator | Survived | UNTRIAGED | |
| 1202 | StringLiteral ×2 | Survived | UNTRIAGED | |
| 1203 | BlockStatement | Survived | UNTRIAGED | |
| 1203 | ConditionalExpression ×2 | Survived | UNTRIAGED | |
| 1203 | EqualityOperator | Survived | UNTRIAGED | |
| 1203 | StringLiteral | Survived | UNTRIAGED | |
| 1205 | BlockStatement | NoCoverage | UNTRIAGED | |
| 1205 | ConditionalExpression ×2 | Survived | UNTRIAGED | |
| 1205 | EqualityOperator | Survived | UNTRIAGED | |
| 1205 | LogicalOperator | Survived | UNTRIAGED | |
| 1205 | StringLiteral | Survived | UNTRIAGED | |
| 1206 | BlockStatement | NoCoverage | UNTRIAGED | |
| 1206 | ConditionalExpression | NoCoverage | UNTRIAGED | |
| 1206 | EqualityOperator ×2 | NoCoverage | UNTRIAGED | |
| 1206 | UpdateOperator | NoCoverage | UNTRIAGED | |
| 1210 | ArithmeticOperator | NoCoverage | UNTRIAGED | |
| 1210 | ConditionalExpression ×2 | NoCoverage | UNTRIAGED | |
| 1210 | EqualityOperator | NoCoverage | UNTRIAGED | |
| 1211 | BooleanLiteral | NoCoverage | UNTRIAGED | |
| 1211 | ConditionalExpression ×4 | NoCoverage | UNTRIAGED | |
| 1211 | EqualityOperator ×2 | NoCoverage | UNTRIAGED | |
| 1211 | LogicalOperator ×2 | NoCoverage | UNTRIAGED | |
| 1211 | MethodExpression | NoCoverage | UNTRIAGED | |
| 1213 | ConditionalExpression ×2 | Survived | UNTRIAGED | |
| 1213 | EqualityOperator | Survived | UNTRIAGED | |
| 1213 | StringLiteral | Survived | UNTRIAGED | |
| 1215 | BlockStatement | NoCoverage | UNTRIAGED | |
| 1233 | ArrowFunction | Survived | UNTRIAGED | |
| 1234 | MethodExpression | Survived | UNTRIAGED | |
| 1235 | ArrowFunction | Survived | UNTRIAGED | |
| 1244 | BlockStatement | NoCoverage | UNTRIAGED | |
| 1248 | BlockStatement | Survived | UNTRIAGED | |

## Task 6 baseline — re-measure (2026-10-05, run 37348781600 on main @ 337e2d3)

| metric | report #1 (baseline) | re-measure | delta |
|---|---|---|---|
| total mutants | 1670 | 1622 | −48 (dead code removed) |
| killed | 942 | 1252 | +310 |
| survived | 468 | 330 | −138 |
| no coverage | 260 | 40 | −220 |
| **mutation score** | **56.41%** | **77.19%** | **+20.78pp** |

Per file (re-measure): metrics.ts 74.68% (144 survived + 34 NoCov),
routing.ts 79.11% (186 survived + 6 NoCov).

**Closure judgment:** 77.19% sits just under the plan's ~80% heuristic —
report #1 is NOT formally closed. Of the 330 survivors, roughly 110 are
the EQUIVALENT/defensive verdicts already ledgered in the batch sections
(their mutants stay green by design). The genuinely untriaged remainder
(~220 survived + 40 NoCov) concentrates in the never-triaged REST regions
— top clusters (by enclosing function, re-measure): routing.ts
getTopModels/resolveGroup locals (26), metrics.ts price chain leftovers
(20), routing.ts modelId/dedup comparators (~37), thanScore comparator
(17), costB comparators (15), metrics.ts billingTier free paths (13),
FALLBACK_GROUP_ORDER (9 — the fallback_groups CHAIN, distinct from
detectGroup's tier fallback), isLastStep display-pipeline leftovers (10).
Fresh report: `/tmp/mutation-report-2/mutation/mutation.json` (artifact
`mutation-report` of run 37348781600).

## Task 5 verdicts — no-coverage sweep (2026-10-05, `test/no-coverage-sweep.test.ts`)

| cluster | mutants | verdict |
|---|---|---|
| `isVirtualGroupRef` | 140 | REAL GAP — full truth table (slash presence, provider∈groupNames, self / `:use-static` id forms). Largest single cluster of report #1. |
| `applyGroupFilters` min_gdpval_pct gate | ~6 | REAL GAP — percentile threshold vs pool max, gate-off, all-unscored pass-through. |
| `detectGroup` no-score fallback list | ~8 | REAL GAP — first unrestricted tier of [scout, operational, tactical, strategic, fallback] wins; positive min skips a tier. |
| `getTopModels` display pipeline (isLastStep, top_k, L1244) | ~30 | REAL GAP — display deliberately differs from resolveGroup: the LAST pipeline step never truncates. Pinned in both directions. |
| `effCost` steps 2–3 (lookupPrice → provider estimate → $0.000020) | ~24 | DEAD — `getM()` guarantees `cost_per_m` is always defined (0/'unknown' heal via `resolveCostPerM`), so the fallbacks were unreachable for every input. Removed per §7; the invariant is pinned by test. |
| `effCost` reachable chain (subscription discount, costMux, typeof) | ~10 | REAL GAP — pinned after the removal. |
| `updateMetrics` (EMA α=0.3, zero-duration guard, benchmarks persist) | 24 | REAL GAP. |
| `billingTier` free paths (:free tag, free_models, discovered-0) | 10 | REAL GAP — qualified/bare/discovered variants. The third `includes(prov+'/'+bare)` check was byte-identical to the first for every slash ref → REMOVED per §7 (each copy masked every mutant on the other; empirically unkillable). |
| `loadModelMap` (valid map, wildcard longest-first, broken YAML) | 4 | REAL GAP. |
| `liveGroupFilterLookups.isFree` (routing.ts ~L135, max_cost 0) | 3 | PARTIAL — `price !== null` and truthy mutants killed via an unpriced third ref (mutant throws on `price.input`); the `price.input === 0 && price.output === 0` conjunct is EQUIVALENT: both callers wrap `isFree` in `admitsZeroCostGroup`, which re-requires token-based, and for token-based providers `effCost(ref) === 0` coincides with a `{0,0}` pricing result (orFallbackPrice only returns `{0,0}` for discovered-0/free-list refs, and both also make resolveCostPerM return 0). Ledgered, not removed — cheap belt-and-braces. |
| `updateMetrics`/misc single mutants (getCapabilityProfiles, aliasesFor, registryCost catch) | ~3 | covered by Batch 2/3 tests or defensive — see batch sections. |

Red-first evidence: 13 representative mutants applied and observed RED
(`/tmp/task5-redfirst.sh` pattern); 1 survivor was the redundancy proof
for the billingTier removal. Lines refer to the pre-sweep tree.

## No-coverage clusters (Task 5 orientation)

| function | NoCoverage mutants |
|---|---|
| routing.ts: export function isVirtualGroupRef(ref: string, groupNames: R | 140 |
| routing.ts: export function applyGroupFilters( | 26 |
| metrics.ts: export function effCost(ref: string): number | 'unknown' { | 25 |
| metrics.ts: export function updateMetrics(ref: string, latMs: number, to | 24 |
| metrics.ts: export function lookupPrice(ref: string): { input: number |  | 21 |
| metrics.ts: export function billingTier(ref: string): number { | 10 |
| metrics.ts: export function loadModelMap(extDir: string): void { | 4 |
| routing.ts: function liveGroupFilterLookups(cfg: Config): GroupFilterLoo | 3 |
| metrics.ts: export function isFreeModelRef( | 2 |
| metrics.ts: function aliasesFor(modelId: string): string[] { | 1 |
| metrics.ts: export function getCapabilityProfiles(): NonNullable<Cache[' | 1 |
| metrics.ts: function registryCost( | 1 |

## Nightly R1 (2026-10-07) — first nightly report, run 37606222840

> Artifact `mutation-report` of "Nightly Mutation Testing" (2026-10-07T10:15Z,
> 44m46s, incremental run, decision core `src/metrics.ts` + `src/routing.ts`).
> Line numbers below are the report's (source = commit faca950, ADR-0025
> Phase B). Triage branch `stryker-triage-r1`. The per-mutant dataset
> (verdict, killing test, rationale) is committed as
> `docs/mutation-data/nightly-r1.json`.
>
> **Corrected after review (same day):** the first version of this section
> reported 70 "false survivors" and 211 real-vacuity findings. A reviewer
> found that the parallel recheck itself was unreliable (see Finding 1); the
> numbers below are from the re-run with confirmed kills.

### Numbers

| | nightly (measured) | after R1 triage (**projected**) |
|---|---|---|
| mutants | 1781 | ≤ 1723 (58 mutants live on code R1 removed) |
| killed | 1346 | ≤ 1611 (+11 killed by the existing suite, +254 by the new tests) |
| survived / no coverage | 382 / 53 | 112 (all ledgered EQUIVALENT) |
| score | 75.58 % | ≈ 93.5 % |

The right-hand column is a **projection, not a measurement**: it subtracts the
58 removed undetected mutants from the total but cannot subtract the KILLED
mutants that also lived on the removed lines (unknown without a re-run), so
it is an upper bound. The real score is re-measured by the next nightly.

Per file (nightly): metrics.ts 167 survived + 35 NoCov (202), routing.ts 215
survived + 18 NoCov (233). Raw report: not committed (2.7 MB) — re-derive it
with `gh run download 37606222840 -n mutation-report`.

### Pre-CDE caveat, quantified: 0 obsolete

The report embeds the exact source it mutated: it is byte-identical to commit
faca950 (Phase B). `git diff faca950 HEAD -- src/metrics.ts src/routing.ts` was
three comment lines at the time of triage (ADR-0025 C/D touched other
modules), so every mutated line still existed semantically. **Obsolete
mutants: 0 / 435.**

### Category distribution (435 undetected = 382 survived + 53 no coverage)

| category | mutants | share | meaning |
|---|---|---|---|
| (c) real vacuity → killed by new tests | **254** | 58.4 % | alive against the full existing suite (confirmed), killed by the R1 tests |
| false survivor → killed by the existing suite | **11** | 2.5 % | the nightly says "Survived", the existing full suite kills it (confirmed); 10 of them are also killed by the new tests alone |
| (b) equivalent | 112 | 25.7 % | 78 distinct lines, rationale per row below |
| (d) dead/redundant code → removed (§7) | 58 | 13.3 % | 26 of the 53 NoCov are here |
| (a) obsolete | 0 | 0 % | |
| (e) cosmetic / untestable | 0 | 0 % | the log-text string literals turned out testable (decision-log shape) |

Survived (382): 234 real vacuity, 11 false survivors, 105 equivalent, 32 dead.
NoCoverage (53): 20 real vacuity, 0 false survivors, 7 equivalent (`?? []`
junk fallbacks), 26 dead. Every mutant has a verdict and every real one a
killing test; nothing is deferred.

### Method (reusable, all in `scripts/`)

1. `mutation-survivors.ts` — per-line worklist of the report; extracts the
   embedded source for the obsolete check.
2. `mutation-recheck.ts` — re-runs every undetected mutant against the FULL
   suite in parallel pristine copies. It first proves the unmutated tree green,
   and **a kill only counts when confirmed**: the failing test file named by
   vitest is re-run ALONE on the same mutated copy (must fail) and ALONE on the
   baseline (must pass); otherwise the mutant is reported `unconfirmed`.
3. `mutation-apply.ts` — re-applies ONE reported mutant by its location for
   red-first evidence (AGENTS.md §4); `mutation-recheck.ts --tests <files>`
   does the same in bulk for the new tests.

Regeneration of the dataset (pristine tree = `c05a4e5`, the triage branch's
base; its decision-core files differ from the nightly-mutated `faca950` only
by three comment lines that shifted no line numbers — the recheck reported
0 stale):

```
gh run download 37606222840 -n mutation-report -D /tmp/r1/report
git archive c05a4e5 | tar -x -C /tmp/r1/pristine        # + ln -s <repo>/node_modules
cp test/cache-per-project-state.test.ts /tmp/r1/pristine/test/   # parallel-safe version
node scripts/mutation-recheck.ts /tmp/r1/report/mutation/mutation.json \
  --tree /tmp/r1/pristine --out /tmp/r1/suite.json --jobs 4 --max-workers 3
# new-tests pass: same tree + the R1 test files, only those files run
node scripts/mutation-recheck.ts <report> --tree /tmp/r1/with-new-tests \
  --out /tmp/r1/new.json --jobs 4 --max-workers 2 --tests <comma-separated R1 test files>
```

Red-first evidence for the batch: all 254 + 11 mutants were re-applied at
their reported location against the nightly source plus the new tests and
observed RED (`newTests: killed` in the dataset for the 254, 10 of the 11); the
unmutated tree with the new tests is green. The exceptions were also applied
individually with `mutation-apply.ts` after the review: the version-counter
round trips (ids 29, 34, 40, 150, 161) and the roundrobin counter (L1106).

### Finding 1 — the first recheck was unreliable; false survivors are rare (11 = 2.5 %)

The first version of this triage reported 70 false survivors (66 killed + 4
timeouts, all four timeouts naming a failing test) and built a "perTest
isolation produces noise" finding on them. Review showed that was an artifact
of the recheck: `test/cache-per-project-state.test.ts` used the FIXED shared
directory `os.tmpdir()/router-state-global` and deletes it in `beforeEach`;
the four parallel recheck jobs raced on it. That test imports only
`cache.ts → session-errors.ts → types` and can never load `metrics.ts` or
`routing.ts`, yet it was recorded as the killer of 14 decision-core mutants.
The test now uses `mkdtempSync`; six concurrent runs of the unfixed file on an
unmutated tree fail 3–7 of 9 tests each, six concurrent runs of the fixed
file pass.

After the fix and with confirmation (above), the full-suite recheck leaves
**11 genuine false survivors**: 424 survive, 11 are killed, 0 time out, 0 are
unconfirmed. Of the 70 earlier "kills", 59 do not reproduce (13 from the race;
the rest — `delegation`, `runtime-overflow-detection`,
`consolidated-routing-cache-pins`, `adr-0021-…`, … — pass when re-run alone
and in the clean run; they were most likely timing failures under the load of
parallel jobs, which is a hypothesis, not a proven cause). The 11 genuine ones
are killed by `no-coverage-sweep` (2), `fallback-chain` (4),
`expensive-model-read-block` (2), `slug-canon-dedup`, `cache-usage-wiring` and
`sort-by-methods`. One mechanism is demonstrated: the broken-YAML test of
`loadModelMap` (`test/no-coverage-sweep.test.ts`) was the ONLY covering test of
a SURVIVED mutant (`catch { }` emptied) because it depended on the previous
test having loaded the map — run alone, which is what StrykerJS perTest does,
it passed vacuously. It now loads a valid map first (red evidence: old test
isolated + emptied catch → SURVIVED; fixed test isolated + emptied catch →
KILLED). Consequence: a nightly survivor is almost always real or equivalent;
the confirmed recheck is cheap insurance, not a required step.

### Finding 2 — real vacuity: where the suite was assertion-light (254)

No product defect was found — the decision core behaves as designed. The 254
are behaviors the suite did not pin. By incident class (the ones this repo
actually had):

- **Gating** (`applyGroupFilters`, live `isFree`, `free_models`): every
  threshold boundary was unpinned (min/max_gdpval, pct, max_cost,
  max_cost_per_m, min_context_length are inclusive), `max_gdpval` null-fail,
  the dedup opt-in, the per-gate drop reasons; `free_models` prefixed vs bare;
  an undeclared provider is pay_per_token for unknown cost but never
  token-based for the $0 admission; a half-zero list price is a real price.
  → `group-filter-boundaries`, `group-filter-live-lookups`.
- **Ordering**: the cost comparators passed because V8's insertion sort only
  ever calls `cmp(later, earlier)` — half of every comparator was dead to the
  suite (the `unknown`-cost branches, the pool tiebreak direction). New tests
  run over all input permutations AND assert the comparator on every ordered
  pair. Same-model variant selection (canonical > dated > versioned > -latest,
  tie rule, 3-variant replacement) was only exercised through one fixture.
  → `min-cost-ordering`, `model-variant-preference`.
- **Cost / pricing** (metrics.ts): stale `'unknown'`/0 placeholder healing vs a
  real configured price; registry retry rules (`:free` only for `:free`, never
  overwriting a hit, alias seed including the FIRST group member); OpenRouter
  paid-index staleness (in-place additions AND same-size table replacement);
  the subscription rule cost (eps × list, multiplier, fallbacks); usage-log
  window boundaries; registry context-window guards.
  → `metrics-decision-core-r1`.
- **Stale-index protection**: the model-map / GDPval version counters are only
  compared with `!==`, which makes a single decrement harmless — but a
  decrement followed by one correct increment returns to the version a cached
  index was built at and serves a stale index. The first ledger version called
  these (L94, L103, L126, L315, L337) EQUIVALENT; five round-trip tests now
  kill them. The same correction applies to Batch 3 L107–110 below and to
  the resolveSlug self-heal version counters (L292–299/318–321, corrected in
  the Batch 3 rows above).
- **Config semantics**: `top_k: 0` means "no limit" (three code paths), a stray
  `pipeline` field on a non-pipeline group is ignored, a non-array
  `free_models` contributes nothing, and roundrobin visits three candidates in
  order (the Batch 4 ledger called the rotation-counter `i - 1` mutant
  equivalent; it is not for 3+ candidates).
- **State contracts**: turn-pin boundaries (`turn-pin-boundaries`), the
  fallback order contents (`fallback-chain`; four of the order mutants were
  already killed by the existing chain tests), the decision-log line shape (old
  assertions were all `toContain` — `group-decision-log`), display dispatch and
  dedup-before-cost-gate (`display-dispatch`), the first-ever GDPval version
  bump building the token index (fresh-module tests).

Killing tests (killed survivors per file; a mutant is attributed to its first
killer): `metrics-decision-core-r1` 75, `display-dispatch` 42,
`group-decision-log` 31, `group-filter-live-lookups` 30,
`group-filter-boundaries` 28, `model-variant-preference` 21,
`min-cost-ordering` 15, `fallback-chain` 6, `turn-pin-boundaries` 6.
+152 tests overall (suite: 1798 passed / 3 skipped after merging main; every
new test red-first against the mutants above).

### Finding 3 — dead and redundant code (58, removed per §7)

- `effCost` steps 2–3 (lookupPrice / provider estimate / $0.000020 default):
  unreachable because `getM()` heals `cost_per_m`. **Process note:** commit
  03a0b8e (Task 5 sweep) documents this removal in its message and in
  `test/no-coverage-sweep.test.ts`, but the source deletion never landed.
  The same commit's `billingTier` third-`includes` removal was missing too.
- `isFreeModelRef` / `billingTier`: the third `freeList.includes(prov/bare)` is
  byte-identical to the first for every slash ref — each copy masked every
  mutant on the other (mutually unkillable).
- `resolveCostPerM` local-provider and discovered-0 steps: clauses of
  `isFreeModelRef`, which the chain consults next (local providers are also
  `billing: subscription` in `PROVIDER_MAP`, so they returned 0 one step
  earlier anyway).
- `orPaidNormIndex` `kModel` strip: `norm()` already keeps only the last
  segment.
- `sortByBillingPreference` `local_before_payg` table (L727/744/754): the
  identity on the tier numbering — takes the default branch.
- `getTopModels` explicit `min_cost_if_all_priced` branch (L1278): identical to
  the generic else (same redundancy removed from `resolveGroup` in Batch 4).

Removals that contain mutants (58): metrics.ts 52, routing.ts 6. They are
removed lines of code, so the mutants disappear with them (they are not counted
as killed in the projection above).

### Equivalent-mutant examples (112 mutants on 78 lines, rationale per row)

- **Junk-array fallbacks (`?? []` → `["Stryker was here"]`, 8):** the fallback
  holds a string; `find`/`filter`/`includes` over it never matches.
- **Guard duplicated by the comparison it guards (12):** `null >= positive
  floor`, `undefined > 0` and `'unknown' <= n` are false anyway, so `v !== null`,
  `g.min_gdpval != null`, the `typeof` half of a price guard etc. cannot change
  an outcome. Same for the turn-pin guards with `turnStartMs <= 0`
  (`turnDriverAt`/`curModelAt` are never negative).
- **Exclude/budget wrappers (3):** `isExcluded` with undefined rules and
  `hasBudget` with an undefined `budget_cache` already pass every ref, so the
  early-return guards in front of them are belt-and-braces.
- **Version-counter initial sentinels (2):** `-1` → `+1` on the `lastIndexVersion`
  style initial values is shadowed by the `=== null` check in front of it.
  (Single decrements of the live counters are NOT equivalent — see Finding 2.)
- **`slice(0, top_k)` with `top_k ≥ length`, `'' ?? ref` vs `'' && ref`,
  `canon.get(null)`:** content-preserving by JavaScript semantics.
- **Earlier-batch verdicts (38 mutants cite Batch 2/3/4):** try/catch-wrapped
  optional chaining in registry code lands in the same `null`; redundant
  guards; idempotent rebuilds. The earlier rationale applies unchanged except
  for the two corrections named in Finding 2.

### Workflow gaps (§7)

Only one: the artifact upload relied on the repo-default retention although
triage happens days later → `retention-days: 90` explicit and pinned. The
incremental state that seeds the next nights comes from `actions/cache`, the
artifact copy is for diagnosis. Scope, schedule and report-only status
untouched. The score threshold is already in the run summary
(`scripts/mutation-summary.ts`).

### Phase-2 evidence (the owner decides)

| input | R1 value |
|---|---|
| undetected mutants triaged | 435 (382 + 53) |
| real vacuity | **254 mutants = 58.4 %**, clustering into ~18 regions → 9 test files, +152 tests |
| product defects found | 0 |
| test-quality defects found | 1 order-dependent test (vacuous in isolation), 1 test that raced on a fixed shared tmp dir (fixed), several assertion-light areas (comparators, log shape, fallback order, version counters) |
| ledger errors found by the re-triage | 2 earlier "equivalent" verdicts were wrong (version-counter round trips, roundrobin counter) |
| dead/redundant code | 58 mutants → 6 removals, one of them a missed removal from an earlier "done" commit |
| false survivors (tool noise) | 11 = 2.5 % |
| equivalent | 112 = 25.7 % |
| triage tax | ~2.2 h for the first pass + ~1.5 h for the review-fix round (mostly waiting for the 25-minute recheck); the three scripts above are reusable for every later report |

Recommendation (data, not a decision): the Phase-2 gate ("only if Phase 1
finds genuine vacuity") is met — 58 % real vacuity is a high yield, and the
findings are in the incident classes this repo has actually had (gating,
ordering, cost, free-tier admission, stale caches). But the yield is a
**first-report effect**: the next nightly on this scope should show few new
survivors (incremental mode makes unchanged nights near-free), so the
*ongoing* tax on the current scope is small, while extending to more files
re-pays the first-report cost (~2 h per ~1 800 mutants). The numbers
therefore support (1) keeping the nightly on the decision core, triaging only
nights where the core changed (the existing operating model), (2) extending
ONE module at a time — the next candidate by blast radius is
`stream-orchestrator.ts` — not suite-wide, and (3) treating
`mutation-recheck.ts` as an optional, cheap pre-triage check rather than a
nightly step: with a parallel-safe suite only 2.5 % of the survivors are
nightly noise, while the equivalent rate (25.7 %) is the irreducible triage
tax. Two cautions from this round: a mutation recheck must run against a
parallel-safe suite and must confirm each kill (the first version of this
ledger was wrong precisely there), and "equivalent" verdicts for counters and
caches deserve a second look at SEQUENCES, not single mutations. The score
(75.6 → ≈ 93.5 %, projected) is not a KPI; the 112 remaining mutants are
ledgered, not open.

### Per-region verdicts

> Nightly R1 line numbers (faca950). Verdict legend: REAL GAP → TESTED (red
> verified, killing test named), FALSE SURVIVOR (killed by the existing full
> suite), DEAD/REDUNDANT → removed, EQUIVALENT (rationale). Where a row says
> "(Batch N ledger)" the earlier batch verdict applies unchanged.

### routing.ts L40-140 — cluster representatives, billing helpers, free_models, live isFree (24 undetected)

Verdicts: EQUIVALENT ×2, REAL-KILLED ×22

| line | mutants | nightly status | verdict | killed by / rationale |
|---|---|---|---|---|
| 49 | 1 | SV ×1 | EQUIVALENT ×1 | canonical() is never evaluated for slug-less refs (their cluster key is the ref itself) |
| 50 | 1 | SV ×1 | EQUIVALENT ×1 | split('/').pop() always returns a string; `'' ?? ref` ≡ `'' && ref` |
| 70 | 2 | SV ×2 | REAL GAP → TESTED ×2 | model-variant-preference |
| 89 | 1 | SV ×1 | REAL GAP → TESTED ×1 | group-filter-live-lookups |
| 90 | 2 | SV ×2 | REAL GAP → TESTED ×2 | group-filter-live-lookups |
| 99 | 2 | SV ×2 | REAL GAP → TESTED ×2 | group-filter-live-lookups |
| 116 | 1 | SV ×1 | REAL GAP → TESTED ×1 | group-filter-live-lookups |
| 117 | 1 | SV ×1 | REAL GAP → TESTED ×1 | group-filter-live-lookups |
| 118 | 1 | SV ×1 | REAL GAP → TESTED ×1 | group-filter-live-lookups |
| 119 | 1 | SV ×1 | REAL GAP → TESTED ×1 | group-filter-live-lookups |
| 120 | 2 | SV ×2 | REAL GAP → TESTED ×2 | group-filter-live-lookups |
| 121 | 2 | SV ×2 | REAL GAP → TESTED ×2 | group-filter-live-lookups |
| 134 | 2 | SV ×2 | REAL GAP → TESTED ×2 | group-filter-live-lookups |
| 136 | 5 | SV ×5 | REAL GAP → TESTED ×5 | group-filter-live-lookups |

### routing.ts L215-340 — applyGroupFilters gates (38 undetected)

Verdicts: REAL-KILLED ×30, EQUIVALENT ×8

| line | mutants | nightly status | verdict | killed by / rationale |
|---|---|---|---|---|
| 221 | 1 | SV ×1 | REAL GAP → TESTED ×1 | group-filter-boundaries |
| 239 | 1 | SV ×1 | REAL GAP → TESTED ×1 | group-filter-boundaries |
| 243 | 1 | SV ×1 | REAL GAP → TESTED ×1 | group-filter-boundaries |
| 255 | 1 | SV ×1 | REAL GAP → TESTED ×1 | group-filter-boundaries |
| 257 | 2 | SV ×2 | REAL GAP → TESTED ×2 | group-filter-boundaries |
| 259 | 4 | SV ×3, NC ×1 | REAL GAP → TESTED ×4 | group-decision-log, group-filter-boundaries |
| 273 | 1 | SV ×1 | REAL GAP → TESTED ×1 | group-filter-boundaries |
| 280 | 1 | SV ×1 | EQUIVALENT ×1 | `undefined > 0` is false: the null guard duplicates the comparison |
| 281 | 2 | SV ×2 | REAL GAP → TESTED ×1; EQUIVALENT ×1 | group-filter-boundaries — `null >= positive floor` is false: the null guard duplicates the comparison |
| 282 | 4 | SV ×4 | REAL GAP → TESTED ×3; EQUIVALENT ×1 | group-filter-boundaries — `undefined > 0` is false: the null guard duplicates the comparison |
| 290 | 3 | SV ×3 | REAL GAP → TESTED ×2; EQUIVALENT ×1 | group-filter-boundaries — `null >= positive threshold` is false: the null guard duplicates the comparison |
| 298 | 1 | SV ×1 | EQUIVALENT ×1 | `undefined > 0` is false: the null guard duplicates the comparison |
| 299 | 2 | SV ×2 | REAL GAP → TESTED ×2 | group-filter-boundaries |
| 308 | 1 | SV ×1 | REAL GAP → TESTED ×1 | group-filter-boundaries |
| 311 | 1 | SV ×1 | REAL GAP → TESTED ×1 | group-filter-boundaries |
| 313 | 2 | SV ×2 | REAL GAP → TESTED ×2 | group-filter-boundaries |
| 314 | 1 | SV ×1 | REAL GAP → TESTED ×1 | group-filter-boundaries |
| 322 | 1 | SV ×1 | REAL GAP → TESTED ×1 | group-filter-boundaries |
| 325 | 3 | SV ×3 | REAL GAP → TESTED ×2; EQUIVALENT ×1 | group-filter-boundaries — `'unknown' <= number` is NaN-false, so the typeof half of the guard is redundant |
| 326 | 1 | SV ×1 | REAL GAP → TESTED ×1 | group-filter-boundaries |
| 333 | 1 | SV ×1 | EQUIVALENT ×1 | `undefined > 0` is false: the null guard duplicates the comparison |
| 334 | 1 | SV ×1 | REAL GAP → TESTED ×1 | group-filter-boundaries |
| 336 | 2 | SV ×2 | REAL GAP → TESTED ×1; EQUIVALENT ×1 | group-filter-boundaries — `null >= positive window` is false: the null guard duplicates the comparison |

### routing.ts L345-410 — fallback order, isVirtualGroupRef (13 undetected)

Verdicts: SUITE-KILLED ×4, REAL-KILLED ×7, EQUIVALENT ×2

| line | mutants | nightly status | verdict | killed by / rationale |
|---|---|---|---|---|
| 349 | 1 | SV ×1 | FALSE SURVIVOR ×1 | killed by the full suite (fallback-chain); 1 also killed in isolation by the new tests |
| 350 | 8 | SV ×8 | REAL GAP → TESTED ×5; FALSE SURVIVOR ×3 | fallback-chain — killed by the full suite (fallback-chain); 3 also killed in isolation by the new tests |
| 375 | 1 | SV ×1 | REAL GAP → TESTED ×1 | fallback-chain |
| 384 | 1 | SV ×1 | EQUIVALENT ×1 | FALLBACK_GROUP_ORDER[length] is undefined → modelGroups[undefined] is falsy |
| 404 | 2 | SV ×2 | REAL GAP → TESTED ×1; EQUIVALENT ×1 | group-filter-live-lookups — a slash-less ref can never equal its own prefix (`ref.slice(0,-1)`) nor prefix + ":use-static", so skipping the early return changes nothing; the `+1` variant is killed by the one-character-provider test |

### routing.ts L440-640 — Router turn pin, discovery, exclude/budget wrappers (22 undetected)

Verdicts: REAL-KILLED ×7, EQUIVALENT ×13, SUITE-KILLED ×2

| line | mutants | nightly status | verdict | killed by / rationale |
|---|---|---|---|---|
| 446 | 5 | SV ×5 | REAL GAP → TESTED ×3; EQUIVALENT ×2 | turn-pin-boundaries — assigning an equal boundary is a no-op; typeof half is redundant for number-typed input |
| 459 | 1 | SV ×1 | REAL GAP → TESTED ×1 | turn-pin-boundaries |
| 473 | 1 | SV ×1 | REAL GAP → TESTED ×1 | turn-pin-boundaries |
| 487 | 5 | SV ×5 | FALSE SURVIVOR ×1; EQUIVALENT ×4 | killed by the full suite (expensive-model-read-block); 1 also killed in isolation by the new tests — turnStartMs <= 0 / non-number: `turnDriverAt < turnStartMs` is false anyway (turnDriverAt >= 0), same return |
| 505 | 6 | SV ×6 | REAL GAP → TESTED ×1; FALSE SURVIVOR ×1; EQUIVALENT ×4 | turn-pin-boundaries — killed by the full suite (expensive-model-read-block); 1 also killed in isolation by the new tests — turnStartMs 0 / non-number both end in the same live-ref return; curModelAt is never negative |
| 544 | 1 | SV ×1 | EQUIVALENT ×1 | isExcluded with undefined rules returns false for every ref (`ctx.rules ?? {}`) |
| 580 | 1 | SV ×1 | REAL GAP → TESTED ×1 | group-filter-live-lookups |
| 620 | 1 | SV ×1 | EQUIVALENT ×1 | applyExcludes with an undefined exclude block returns the refs unchanged |
| 637 | 1 | SV ×1 | EQUIVALENT ×1 | hasBudget with an undefined budget_cache admits every ref |

### routing.ts L690-830 — sort comparators (21 undetected)

Verdicts: EQUIVALENT ×2, REAL-KILLED ×15, REMOVED ×4

| line | mutants | nightly status | verdict | killed by / rationale |
|---|---|---|---|---|
| 690 | 1 | SV ×1 | EQUIVALENT ×1 | single-element pool: `[...pool, ...rest]` equals `sorted` (Batch 1 L669) |
| 697 | 1 | SV ×1 | REAL GAP → TESTED ×1 | min-cost-ordering |
| 698 | 2 | SV ×2 | REAL GAP → TESTED ×2 | min-cost-ordering |
| 727 | 1 | SV ×1 | EQUIVALENT ×1 | '' falls to the switch default exactly like 'default' |
| 744 | 2 | SV ×2 | DEAD/REDUNDANT → removed ×2 | local_before_payg rank table (identity on the tier numbering; local-vs-payg ties fall to cost, Batch 1 L720) — removed |
| 754 | 2 | SV ×2 | DEAD/REDUNDANT → removed ×2 | local_before_payg case label: identical to the default arm — removed |
| 775 | 1 | SV ×1 | REAL GAP → TESTED ×1 | min-cost-ordering |
| 776 | 2 | SV ×2 | REAL GAP → TESTED ×2 | min-cost-ordering |
| 778 | 2 | SV ×2 | REAL GAP → TESTED ×2 | min-cost-ordering |
| 797 | 4 | SV ×3, NC ×1 | REAL GAP → TESTED ×4 | min-cost-ordering |
| 798 | 1 | NC ×1 | REAL GAP → TESTED ×1 | min-cost-ordering |
| 800 | 2 | SV ×2 | REAL GAP → TESTED ×2 | min-cost-ordering |

### routing.ts L860-1010 — resolve cascade, same-model dedup, variant preference (27 undetected)

Verdicts: REAL-KILLED ×23, EQUIVALENT ×4

| line | mutants | nightly status | verdict | killed by / rationale |
|---|---|---|---|---|
| 867 | 2 | SV ×2 | REAL GAP → TESTED ×2 | display-dispatch |
| 874 | 1 | SV ×1 | EQUIVALENT ×1 | unknown fallback group name → `!fbGroup` continue |
| 876 | 1 | SV ×1 | REAL GAP → TESTED ×1 | display-dispatch |
| 878 | 1 | SV ×1 | REAL GAP → TESTED ×1 | display-dispatch |
| 914 | 2 | SV ×2 | REAL GAP → TESTED ×1; EQUIVALENT ×1 | model-variant-preference — the incumbent is always present in result, so indexOf never misses |
| 915 | 1 | SV ×1 | REAL GAP → TESTED ×1 | model-variant-preference |
| 986 | 1 | SV ×1 | EQUIVALENT ×1 | split('/').pop() always returns a string |
| 987 | 1 | SV ×1 | EQUIVALENT ×1 | split('/').pop() always returns a string |
| 990 | 1 | SV ×1 | REAL GAP → TESTED ×1 | model-variant-preference |
| 1004 | 3 | SV ×3 | REAL GAP → TESTED ×3 | model-variant-preference |
| 1006 | 9 | SV ×9 | REAL GAP → TESTED ×9 | model-variant-preference |
| 1008 | 4 | SV ×4 | REAL GAP → TESTED ×4 | model-variant-preference |

### routing.ts L1060-1180 — resolveGroup, decision log, detectGroup (56 undetected)

Verdicts: REAL-KILLED ×49, EQUIVALENT ×7

| line | mutants | nightly status | verdict | killed by / rationale |
|---|---|---|---|---|
| 1061 | 1 | SV ×1 | REAL GAP → TESTED ×1 | group-decision-log |
| 1069 | 6 | SV ×5, NC ×1 | REAL GAP → TESTED ×5; EQUIVALENT ×1 | group-decision-log — the length comparison only skips work when nothing was dropped; the kept-set diff is empty then |
| 1071 | 5 | NC ×5 | REAL GAP → TESTED ×5 | group-decision-log |
| 1095 | 1 | SV ×1 | EQUIVALENT ×1 | '' taskType ranks like gdpval (Batch 4 L1060) |
| 1096 | 3 | SV ×3 | REAL GAP → TESTED ×3 | display-dispatch |
| 1099 | 2 | SV ×2 | REAL GAP → TESTED ×2 | display-dispatch, group-filter-live-lookups |
| 1102 | 4 | SV ×4 | REAL GAP → TESTED ×2; EQUIVALENT ×2 | group-filter-live-lookups — slice(0, top_k) with top_k ≥ length is content-preserving (Batch 4 L1064-1067) |
| 1106 | 1 | SV ×1 | REAL GAP → TESTED ×1 | display-dispatch (CORRECTS the Batch 4 ledger: `i + 1` → `i - 1` is NOT equivalent for 3+ candidates — the second pick becomes the last element) |
| 1107 | 1 | SV ×1 | REAL GAP → TESTED ×1 | display-dispatch |
| 1114 | 4 | SV ×4 | REAL GAP → TESTED ×2; EQUIVALENT ×2 | group-filter-live-lookups — slice(0, top_k) with top_k ≥ length is content-preserving (Batch 4 L1078) |
| 1119 | 5 | SV ×3, NC ×2 | REAL GAP → TESTED ×5 | group-decision-log |
| 1139 | 1 | NC ×1 | REAL GAP → TESTED ×1 | group-decision-log |
| 1140 | 7 | SV ×7 | REAL GAP → TESTED ×6; EQUIVALENT ×1 | group-decision-log — '' taskType ranks like gdpval (Batch 4 L1060) |
| 1141 | 1 | SV ×1 | REAL GAP → TESTED ×1 | group-decision-log |
| 1142 | 1 | SV ×1 | REAL GAP → TESTED ×1 | group-decision-log |
| 1146 | 2 | SV ×1, NC ×1 | REAL GAP → TESTED ×2 | group-decision-log |
| 1147 | 2 | NC ×1, SV ×1 | REAL GAP → TESTED ×2 | group-decision-log |
| 1164 | 1 | SV ×1 | REAL GAP → TESTED ×1 | display-dispatch |
| 1166 | 1 | SV ×1 | REAL GAP → TESTED ×1 | display-dispatch |
| 1168 | 1 | SV ×1 | REAL GAP → TESTED ×1 | display-dispatch |
| 1169 | 2 | SV ×2 | REAL GAP → TESTED ×2 | display-dispatch |
| 1176 | 3 | SV ×3 | REAL GAP → TESTED ×3 | display-dispatch |
| 1178 | 1 | SV ×1 | REAL GAP → TESTED ×1 | display-dispatch |

### routing.ts L1245-1316 — getTopModels display (32 undetected)

Verdicts: REAL-KILLED ×26, EQUIVALENT ×3, SUITE-KILLED ×1, REMOVED ×2

| line | mutants | nightly status | verdict | killed by / rationale |
|---|---|---|---|---|
| 1248 | 3 | NC ×2, SV ×1 | REAL GAP → TESTED ×3 | display-dispatch |
| 1249 | 4 | SV ×4 | REAL GAP → TESTED ×4 | display-dispatch |
| 1261 | 1 | SV ×1 | REAL GAP → TESTED ×1 | display-dispatch |
| 1263 | 3 | SV ×3 | REAL GAP → TESTED ×3 | display-dispatch |
| 1267 | 3 | SV ×3 | REAL GAP → TESTED ×2; EQUIVALENT ×1 | display-dispatch — '' taskType ranks like gdpval (Batch 4 L1060) |
| 1268 | 3 | SV ×3 | REAL GAP → TESTED ×3 | display-dispatch |
| 1270 | 2 | SV ×2 | REAL GAP → TESTED ×2 | display-dispatch, group-filter-live-lookups |
| 1276 | 4 | SV ×4 | REAL GAP → TESTED ×1; FALSE SURVIVOR ×1; EQUIVALENT ×2 | group-filter-live-lookups — killed by the full suite (no-coverage-sweep); 1 also killed in isolation by the new tests — slice(0, top_k) with top_k ≥ length is content-preserving (Batch 4 L1064-1067) |
| 1278 | 4 | SV ×4 | REAL GAP → TESTED ×2; DEAD/REDUNDANT → removed ×2 | display-dispatch — getTopModels min_cost_if_all_priced branch dispatches exactly like the generic else — removed |
| 1280 | 1 | NC ×1 | REAL GAP → TESTED ×1 | group-filter-live-lookups |
| 1298 | 1 | SV ×1 | REAL GAP → TESTED ×1 | display-dispatch |
| 1299 | 1 | SV ×1 | REAL GAP → TESTED ×1 | display-dispatch |
| 1300 | 1 | SV ×1 | REAL GAP → TESTED ×1 | display-dispatch |
| 1309 | 1 | NC ×1 | REAL GAP → TESTED ×1 | display-dispatch |

### metrics.ts L60-350 — model map, alias index, GDPval index, slug canon (40 undetected)

Verdicts: EQUIVALENT ×25, REAL-KILLED ×13, SUITE-KILLED ×2

| line | mutants | nightly status | verdict | killed by / rationale |
|---|---|---|---|---|
| 68 | 1 | SV ×1 | EQUIVALENT ×1 | initial wildcard list is overwritten by any loadModelMap/setModelMap before the first lookup |
| 73 | 1 | SV ×1 | REAL GAP → TESTED ×1 | metrics-decision-core-r1 |
| 83 | 1 | SV ×1 | REAL GAP → TESTED ×1 | metrics-decision-core-r1 |
| 85 | 4 | SV ×4 | EQUIVALENT ×4 | Object.entries of a parsed YAML map yields string keys only — the guard is a type-narrowing belt |
| 86 | 2 | SV ×2 | REAL GAP → TESTED ×2 | metrics-decision-core-r1 |
| 94 | 1 | SV ×1 | REAL GAP → TESTED ×1 | metrics-decision-core-r1 |
| 95 | 1 | SV ×1 | FALSE SURVIVOR ×1 | killed by the full suite (no-coverage-sweep); 1 also killed in isolation by the new tests |
| 100 | 1 | SV ×1 | REAL GAP → TESTED ×1 | metrics-decision-core-r1 |
| 102 | 1 | SV ×1 | REAL GAP → TESTED ×1 | metrics-decision-core-r1 |
| 103 | 1 | SV ×1 | REAL GAP → TESTED ×1 | metrics-decision-core-r1 |
| 112 | 1 | SV ×1 | REAL GAP → TESTED ×1 | metrics-decision-core-r1 |
| 126 | 1 | SV ×1 | REAL GAP → TESTED ×1 | metrics-decision-core-r1 |
| 146 | 2 | SV ×2 | EQUIVALENT ×2 | slash-less refs return `ref` under every variant (Batch 3 L128-130) |
| 181 | 1 | SV ×1 | EQUIVALENT ×1 | alias-index version init: the `modelMapAliasIndex === null` check short-circuits first |
| 190 | 1 | SV ×1 | EQUIVALENT ×1 | `slug == null` half of the skip guard: null-slug groups are never queried (aliasesFor early-returns); the slash-key half is killed |
| 193 | 1 | SV ×1 | REAL GAP → TESTED ×1 | metrics-decision-core-r1 |
| 206 | 2 | SV ×2 | EQUIVALENT ×2 | aliasesFor early return: null-slug lookups end in an empty group either way (Batch 3 L188-194) |
| 207 | 3 | SV ×3 | EQUIVALENT ×3 | staleness/rebuild checks: rebuilding is idempotent (Batch 3 L188-194) |
| 210 | 3 | NC ×1, SV ×2 | EQUIVALENT ×3 | self-filter / `?? []`: retrying the already-missed id is a harmless extra miss, the `?? []` is unreachable for a mapped slug (Batch 3 L188-194) |
| 221 | 1 | SV ×1 | EQUIVALENT ×1 | equal scores store the same value |
| 268 | 2 | SV ×2 | EQUIVALENT ×2 | regex anchor variants are indistinguishable for realistic digit-run segments (Batch 3 L249-253) |
| 294 | 1 | SV ×1 | EQUIVALENT ×1 | slug-canon cache check: rebuilding is idempotent (Batch 3 L277-283) |
| 298 | 3 | SV ×3 | FALSE SURVIVOR ×1; EQUIVALENT ×2 | killed by the full suite (slug-canon-dedup) — twin-condition variants map keys to themselves or to an equal-score twin (Batch 3 L277-283) |
| 315 | 1 | SV ×1 | REAL GAP → TESTED ×1 | metrics-decision-core-r1 |
| 335 | 1 | SV ×1 | EQUIVALENT ×1 | heal is idempotent (Batch 3 L292-299) |
| 337 | 1 | SV ×1 | REAL GAP → TESTED ×1 | metrics-decision-core-r1 |
| 346 | 1 | SV ×1 | EQUIVALENT ×1 | redundant guard: the next line returns the same null (Batch 3 L330) |

### metrics.ts L351-600 — slug pipeline, context window, state setters (32 undetected)

Verdicts: EQUIVALENT ×23, REAL-KILLED ×8, SUITE-KILLED ×1

| line | mutants | nightly status | verdict | killed by / rationale |
|---|---|---|---|---|
| 351 | 2 | SV ×2 | EQUIVALENT ×2 | empty-gdpval ternary: check 1 already restores from the cache (Batch 3 L335) |
| 362 | 1 | SV ×1 | EQUIVALENT ×1 | optional chaining on a cache that is always an object (Batch 3 L346-347) |
| 371 | 7 | SV ×7 | EQUIVALENT ×7 | canon.get(null\|undefined) is undefined, so `?? matched` returns the same null/undefined |
| 393 | 1 | SV ×1 | EQUIVALENT ×1 | rebuilding the token index on every call is a performance difference only |
| 397 | 1 | SV ×1 | REAL GAP → TESTED ×1 | metrics-decision-core-r1 |
| 409 | 1 | SV ×1 | FALSE SURVIVOR ×1 | killed by the full suite (cache-usage-wiring); 1 also killed in isolation by the new tests |
| 441 | 4 | SV ×4 | EQUIVALENT ×4 | no-slash refs and a missing registry both end in the try/catch → scan-cache fallthrough |
| 444 | 1 | SV ×1 | EQUIVALENT ×1 | optional chaining crash is caught by the surrounding try/catch (degraded registry path) |
| 445 | 1 | SV ×1 | EQUIVALENT ×1 | `undefined > 0` is false, so the typeof half of the guard is redundant |
| 454 | 1 | SV ×1 | EQUIVALENT ×1 | `?? []` fallback holds a string; find() over it never matches |
| 525 | 1 | SV ×1 | REAL GAP → TESTED ×1 | metrics-decision-core-r1 |
| 534 | 3 | SV ×3 | REAL GAP → TESTED ×2; EQUIVALENT ×1 | metrics-decision-core-r1 — Object.assign(gdpval, undefined) is a no-op; the extra version bump only rebuilds an index |
| 538 | 1 | SV ×1 | REAL GAP → TESTED ×1 | metrics-decision-core-r1 |
| 539 | 1 | SV ×1 | REAL GAP → TESTED ×1 | metrics-decision-core-r1 |
| 552 | 1 | SV ×1 | EQUIVALENT ×1 | spreading undefined capability_profiles is a no-op |
| 555 | 1 | SV ×1 | EQUIVALENT ×1 | spreading undefined gdpval_scores is a no-op; extra bump only rebuilds an index |
| 560 | 1 | SV ×1 | EQUIVALENT ×1 | Object.assign(merged, undefined) is a no-op |
| 564 | 1 | SV ×1 | REAL GAP → TESTED ×1 | metrics-decision-core-r1 |
| 590 | 1 | SV ×1 | EQUIVALENT ×1 | capabilityProfiles[null\|undefined] is undefined → the next line returns the same null |
| 598 | 1 | NC ×1 | REAL GAP → TESTED ×1 | metrics-decision-core-r1 |

### metrics.ts L600-860 — cost resolution, getM, updateMetrics, free/billing (44 undetected)

Verdicts: REMOVED ×17, EQUIVALENT ×5, REAL-KILLED ×21, SUITE-KILLED ×1

| line | mutants | nightly status | verdict | killed by / rationale |
|---|---|---|---|---|
| 634 | 2 | SV ×2 | DEAD/REDUNDANT → removed ×2 | resolveCostPerM local-provider step: masked by the subscription step (local providers are billing:subscription) and by isFreeModelRef — removed |
| 647 | 4 | SV ×4 | DEAD/REDUNDANT → removed ×4 | resolveCostPerM discovered-0 step: duplicate of isFreeModelRef's discovered check — removed |
| 648 | 2 | SV ×2 | DEAD/REDUNDANT → removed ×2 | resolveCostPerM discovered-0 step: duplicate of isFreeModelRef's discovered check — removed |
| 669 | 1 | SV ×1 | EQUIVALENT ×1 | Config.model_metrics is a required field; optional chaining is belt-and-braces |
| 679 | 6 | SV ×6 | REAL GAP → TESTED ×6 | metrics-decision-core-r1 |
| 700 | 1 | SV ×1 | FALSE SURVIVOR ×1 | killed by the full suite (sort-by-methods); 1 also killed in isolation by the new tests |
| 714 | 5 | SV ×5 | REAL GAP → TESTED ×5 | metrics-decision-core-r1 |
| 716 | 1 | SV ×1 | REAL GAP → TESTED ×1 | metrics-decision-core-r1 |
| 756 | 1 | SV ×1 | EQUIVALENT ×1 | lookupCapability(ref, <other column>) finds no such profile key → null → same gdpval fallthrough |
| 795 | 2 | SV ×2 | REAL GAP → TESTED ×2 | metrics-decision-core-r1 |
| 797 | 2 | SV ×2 | REAL GAP → TESTED ×1; DEAD/REDUNDANT → removed ×1 | metrics-decision-core-r1 — isFreeModelRef free-list check masked by the byte-identical third check — duplicate removed |
| 798 | 4 | SV ×4 | REAL GAP → TESTED ×3; DEAD/REDUNDANT → removed ×1 | metrics-decision-core-r1 — bare-id derivation masked by the duplicate third check — duplicate removed |
| 799 | 2 | NC ×1, SV ×1 | REAL GAP → TESTED ×2 | metrics-decision-core-r1 |
| 800 | 3 | NC ×1, SV ×2 | DEAD/REDUNDANT → removed ×3 | third free-list check byte-identical to the first for every slash ref — removed |
| 803 | 1 | SV ×1 | EQUIVALENT ×1 | `?? []` fallback holds a string; find() over it never matches |
| 826 | 1 | SV ×1 | EQUIVALENT ×1 | an empty billing string falls to tier 3 exactly like pay_per_token |
| 837 | 1 | SV ×1 | DEAD/REDUNDANT → removed ×1 | billingTier free-list check masked by the duplicate third check — duplicate removed |
| 838 | 2 | SV ×2 | REAL GAP → TESTED ×1; DEAD/REDUNDANT → removed ×1 | metrics-decision-core-r1 — bare-id derivation masked by the duplicate third check — duplicate removed |
| 840 | 2 | SV ×2 | DEAD/REDUNDANT → removed ×2 | third free-list check byte-identical to the first for every slash ref — removed |
| 842 | 1 | NC ×1 | EQUIVALENT ×1 | `?? []` fallback holds a string; find() over it never matches |

### metrics.ts L880-1150 — registry lookup, pricing chain, effCost, subscription rule (70 undetected)

Verdicts: REAL-KILLED ×20, EQUIVALENT ×15, REMOVED ×35

| line | mutants | nightly status | verdict | killed by / rationale |
|---|---|---|---|---|
| 899 | 2 | SV ×2 | REAL GAP → TESTED ×2 | metrics-decision-core-r1 |
| 910 | 1 | SV ×1 | REAL GAP → TESTED ×1 | metrics-decision-core-r1 |
| 920 | 1 | SV ×1 | EQUIVALENT ×1 | registryCost is wrapped in try/catch → TypeError → null (Batch 2 L901) |
| 928 | 1 | SV ×1 | EQUIVALENT ×1 | PROVIDER_MAP miss crashes into the same try/catch null (Batch 2 L909-910) |
| 929 | 1 | SV ×1 | EQUIVALENT ×1 | retrying the primary provider with an undefined alias yields the same miss (Batch 2 L909-910) |
| 931 | 2 | SV ×2 | EQUIVALENT ×2 | destructure of a missing cost → TypeError → catch → null (Batch 2 L912) |
| 933 | 3 | SV ×3 | REAL GAP → TESTED ×3 | metrics-decision-core-r1 |
| 938 | 1 | SV ×1 | REAL GAP → TESTED ×1 | metrics-decision-core-r1 |
| 940 | 1 | NC ×1 | EQUIVALENT ×1 | missing return yields undefined ≡ null for every caller (Batch 2 L921) |
| 966 | 3 | SV ×3 | EQUIVALENT ×3 | redundant gate: the generic `{input: cost, output: cost}` produces the identical sentinel (Batch 2 L947) |
| 989 | 1 | SV ×1 | EQUIVALENT ×1 | first call: `pricing !== null` already differs from the initial identity |
| 994 | 3 | SV ×3 | REAL GAP → TESTED ×2; EQUIVALENT ×1 | metrics-decision-core-r1 — rebuilding the paid index on every call is a performance difference only |
| 999 | 8 | SV ×8 | DEAD/REDUNDANT → removed ×8 | kModel prefix strip removed: norm() already keeps only the last path segment, so every variant produced the same key |
| 1001 | 1 | SV ×1 | REAL GAP → TESTED ×1 | metrics-decision-core-r1 |
| 1016 | 4 | SV ×4 | REAL GAP → TESTED ×4 | metrics-decision-core-r1 |
| 1018 | 1 | NC ×1 | EQUIVALENT ×1 | `?? []` fallback holds a string; find() over it never matches |
| 1019 | 1 | SV ×1 | REAL GAP → TESTED ×1 | metrics-decision-core-r1 |
| 1020 | 2 | SV ×2 | REAL GAP → TESTED ×1; EQUIVALENT ×1 | metrics-decision-core-r1 — `?? []` fallback holds a string; includes(ref) never matches |
| 1064 | 1 | SV ×1 | REAL GAP → TESTED ×1 | metrics-decision-core-r1 |
| 1096 | 3 | SV ×3 | REAL GAP → TESTED ×2; EQUIVALENT ×1 | metrics-decision-core-r1 — `'unknown' > 0` is false, so the typeof half of the guard is redundant |
| 1118 | 1 | SV ×1 | EQUIVALENT ×1 | `null * costMux(prov)` is 0 — same as the explicit early return |
| 1119 | 1 | SV ×1 | REAL GAP → TESTED ×1 | metrics-decision-core-r1 |
| 1123 | 2 | NC ×1, SV ×1 | DEAD/REDUNDANT → removed ×2 | effCost step 2 unreachable (getM heals cost_per_m to a defined value) — removed |
| 1125 | 3 | NC ×3 | DEAD/REDUNDANT → removed ×3 | effCost step 2 unreachable — removed |
| 1126 | 10 | NC ×10 | DEAD/REDUNDANT → removed ×10 | effCost step 2 unreachable — removed |
| 1127 | 1 | NC ×1 | DEAD/REDUNDANT → removed ×1 | effCost step 2 unreachable — removed |
| 1134 | 2 | NC ×1, SV ×1 | DEAD/REDUNDANT → removed ×2 | effCost step 3 unreachable — removed |
| 1137 | 3 | NC ×3 | DEAD/REDUNDANT → removed ×3 | effCost step 3 unreachable — removed |
| 1140 | 2 | NC ×2 | DEAD/REDUNDANT → removed ×2 | effCost step 3 unreachable — removed |
| 1141 | 4 | NC ×4 | DEAD/REDUNDANT → removed ×4 | effCost step 3 unreachable — removed |

### metrics.ts L1170-1210 — usage windows (16 undetected)

Verdicts: EQUIVALENT ×3, REAL-KILLED ×13

| line | mutants | nightly status | verdict | killed by / rationale |
|---|---|---|---|---|
| 1176 | 1 | NC ×1 | EQUIVALENT ×1 | `?? []` fallback holds a string; the filter predicate never matches |
| 1177 | 1 | SV ×1 | REAL GAP → TESTED ×1 | metrics-decision-core-r1 |
| 1187 | 1 | NC ×1 | EQUIVALENT ×1 | `?? []` fallback holds a string; `undefined > cutoff` is false |
| 1188 | 1 | SV ×1 | REAL GAP → TESTED ×1 | metrics-decision-core-r1 |
| 1199 | 3 | SV ×3 | REAL GAP → TESTED ×3 | metrics-decision-core-r1 |
| 1201 | 1 | NC ×1 | EQUIVALENT ×1 | `?? []` fallback holds a string; `undefined <= cutoff` is false and the cache check skips it |
| 1202 | 8 | SV ×8 | REAL GAP → TESTED ×8 | metrics-decision-core-r1 |

## Nightly R2 (2026-10-08) — first re-measure after R1, run 37764383801

> Artifact `mutation-report` of "Nightly Mutation Testing" (2026-10-08T10:34Z,
> incremental run on main @ 6c9ca6d — the report source is byte-identical to
> that commit). Triage branch `mutation-r2-triage`. Per-mutant dataset:
> `docs/mutation-data/nightly-r2.json`.

### Numbers

| | R1 nightly | R1 projection | **R2 measured** | after R2 triage (projected) |
|---|---|---|---|---|
| mutants | 1781 | ≤ 1723 | **1720** | ≤ 1715 (5 mutants on code removed below) |
| killed + timeout | 1346 | ≤ 1611 | **1588** | 1604 (+12 false survivors, +4 new kills) |
| survived / no coverage | 382 / 53 | 112 | **124 / 8** | 111 (all ledgered EQUIVALENT) |
| score | 75.58 % | ≈ 93.5 % | **92.33 %** | ≈ 93.5 % |

The gap to the R1 projection (20 undetected mutants beyond its 112) is fully
explained: 12 recurring false survivors (below), 6 mutants on code that
landed after R1 (budget pacing, task-type Phase 4) and 2 bare-id mutants
(metrics.ts L790/L829) that R1 counted as killed/removed — the line existed
in two functions with identical text, and R1's verdict belonged to the
removed third copy. One R1 EQUIVALENT (L832) sits on code removed below.

### Verdicts (132 undetected = 124 survived + 8 no coverage)

| category | mutants | how it was decided |
|---|---|---|
| EQUIVALENT, carried from R1 | 111 | `mutation-carryover.ts`: same mutator, replacement, mutated text and ±1 line of context as an R1 EQUIVALENT row — the code is untouched, the R1 rationale applies |
| SUITE-KILLED (recurring false survivor) | 12 | R1 had confirmed all 12 KILLED; `mutation-recheck.ts` confirms it again (killer file fails alone on the mutant, passes alone on the baseline) |
| REAL GAP → TESTED | 4 | `[paced]` marker of the group decision line (routing.ts L1164) had no test — new case in `test/group-decision-log.test.ts` |
| REDUNDANT → REMOVED (§7) | 5 | see below |
| NEW, untriaged | 0 | |

**Recurring false survivors (12).** `FALLBACK_GROUP_ORDER` (9 mutants,
L350-351, a static module-level array literal), the turn-pin guards L488/L506
and the slug-twin guard metrics.ts L298. In every case Stryker's perTest
coverage attributes tests from the killing file but NOT the killing test
(0/13, 11/43, 9/43, 1/15), so the nightly never runs it, and incremental mode
re-uses the stale result night after night. They are not suite gaps — the
full suite kills each of them — but they will reappear in every report.
The carry-over therefore routes them to `recheck`, not to `ledgered`: a
mutant once confirmed killed that shows up undetected again is EITHER this
attribution noise OR a weakened test, and only a recheck tells which.

**Removed (§7, 5 mutants).**
- `billingTier` duplicated `isFreeModelRef`'s free checks (`:free` tag,
  `free_models` list incl. the bare id, discovered `cost_per_m === 0`) line by
  line; its own doc comment already claimed it used `isFreeModelRef`. It now
  delegates (local providers return tier 2 before the call, so
  `isFreeModelRef`'s local branch cannot change the tier). Mutants 437, 444.
- `isFreeModelRef`'s bare-id ternary (`ref.includes('/') ? … : ref`) is now
  `ref.slice(ref.indexOf('/') + 1)`: a slashless ref is its own id, and the
  line above already checked the full ref, so the `includes('/')` test could
  not change an outcome. Mutant 393.
- `paceDemote`'s two fast-path guards (`paced.size === 0`,
  `!refs.some(isPaced)`) — a stable partition with nothing paced already IS
  the identity order. Mutants 1476, 1482. (`formatGroupDecision` now also
  computes the paced set once per line instead of once per candidate.)

Red-first evidence: the four nightly `[paced]` mutants plus two hand-made
ones (paceDemote bypassed, partition order swapped) were applied to the
source and the new test was observed RED for each, before and after the
§7 changes. The removals are behaviour-preserving refactors (no red test by
definition); the full suite stayed green across them.

### Method: carry-over first, recheck second, triage last

```
gh run download 37764383801 -n mutation-report -D /tmp/r2/report
# 1. carry verdicts over from every earlier ledger (oldest first)
node scripts/mutation-carryover.ts /tmp/r2/report/mutation/mutation.json \
  --ledger docs/mutation-data/nightly-r1.json --out /tmp/r2/carry.json
#    -> 132 undetected: 112 ledgered, 12 recheck, 8 triage
# 2. recheck everything not ledgered against the full suite
git clone <repo> /tmp/r2/tree && git -C /tmp/r2/tree checkout --detach 6c9ca6d
ln -s <repo>/node_modules /tmp/r2/tree/node_modules
node scripts/mutation-recheck.ts <report filtered to the 20> --tree /tmp/r2/tree \
  --out /tmp/r2/recheck.json --jobs 4 --max-workers 2      # ~6 min
# 3. triage what is left (8 here) by hand
```

The pristine tree must be a git checkout (not `git archive`):
`test/no-external-references.test.ts` runs `git ls-files`, so a plain
extracted tree fails the recheck's baseline gate.

`mutation-carryover.ts` keys a mutant by its source — file, mutator,
replacement, mutated text and the trimmed line with both neighbours — never
by report line or id, which shift with every edit. Any edit on or next to a
mutant makes it NEW (conservative); conflicting verdicts for one key go to
triage. The R1 dataset was backfilled with the `original`/`context` columns
from its own artifact (`--backfill`), which expires 90 days after the run;
both datasets are now one row per line, so a re-triage diff shows exactly the
verdicts that changed.

**Triage tax this round:** ~10 min of analysis on top of a ~6-min recheck,
against ~3.7 h for R1. The scope stays report-only; this is the steady-state
cost the R1 recommendation predicted for unchanged nights.

## Nightly R3 (2026-10-08) — Phase 2 scope extension: stream orchestrator, LOCAL first report

> First mutation report for `src/stream-orchestrator.ts` (Phase 2, 2026-10-08
> owner go: extend the nightly ONE module at a time, next candidate the stream
> orchestrator). Measured LOCALLY (see Method) on the 6c9ca6d source — the
> scope change itself was not on main yet, so no nightly artifact exists;
> the first nightly with the extended scope produces the official artifact.
> 1085 mutants, 31.52 % (342 killed / 464 survived / 279 no
> coverage). This is a **first-report baseline** on a large (~1340 lines),
> still thinly tested module: only 8 of the 743 undetected mutants are killed
> by the full suite, meaning the suite reaches very few of the mutated
> expressions. These 743 are therefore genuine coverage gaps (not equivalents)
> and the correct reading of the score is "not yet covered", not "poorly
> tested".
>
> Mutant inventory: 353 distinct mutated lines; top survivors by mutant count
> are the probe-selection logic (L1107, 12 mutants), the rate-limit wait pool
> (L549), the coalescing pipeline (L465), and the decision formatting (L1204).
> The 8 false survivors are all `LogicalOperator` / `MethodExpression` on
> guarded expressions the existing tests do exercise (rate-limit-wait,
> consolidated-stream-error-pins, provider-breaker-orchestration,
> adr-0021) — Stryker's related-test selection simply never ran them.

### Numbers

| | first report |
|---|---|
| mutants | 1085 |
| killed | 342 (31.5 %) |
| survived / no coverage | 464 / 279 |
| undetected | 743 (353 distinct lines) |
| false survivors (full-suite recheck) | 8 killed by existing tests |

### Verdicts

| category | count | action |
|---|---|---|
| FALSE SURVIVOR (the related-test selection missed them; the FULL suite kills them) | 8 | ledgered; the carry-over routes them to `recheck` |
| NEW — coverage gap | 735 | triage over time via the ledger |

The ledger pattern from R2 applies from R4 onward: `scripts/mutation-carryover.ts`
will carry each line's verdict forward (all 743 are `NEW` for this first
report), and the incremental nightly makes unchanged nights cheap. This report
is a measurement baseline, not a defect report.

### Method

```
# Local first report (no nightly artifact exists yet for the extended scope):
git clone <repo> /tmp/r3/tree && git -C /tmp/r3/tree checkout --detach 6c9ca6d
ln -s <repo>/node_modules /tmp/r3/tree/node_modules
cd /tmp/r3/tree && npx stryker run --mutate src/stream-orchestrator.ts \
  --incremental false --concurrency 6        # ~14 min, 1085 mutants
# R3 is a first report: every undetected mutant is NEW (no R1/R2 ledger entries
# for this file); recheck the full suite to separate true gaps from noise:
node scripts/mutation-recheck.ts /tmp/r3/tree/reports/mutation/mutation.json \
  --tree <full repo checkout> --out /tmp/r3/recheck.json \
  --jobs 4 --max-workers 2          # ~6.5 h for 743 mutants
```

The 743 survivors are almost entirely uncovered code: with only 8 kills the
existing tests touch a tiny fraction of the mutated surface (probe selection,
rate-limit waits, breaker gating). Recommended strategy: write tests
red-first around the module's public orchestration surface (`Router.run()` and
the probe/fallback gates), not mutant-by-mutant.

### B3 first slice (2026-10-09): cooldown-collapse retried narrations

The two largest single-line clusters of the 735 gaps are closed:

| cluster | mutants | closed by |
|---|---|---|
| L1204 collapse-wait guard (`waitMaxMs > 0 && bestSecs * 1000 <= waitMaxMs`) | 10 (5 killed) | branch-distinctive assertions: the wait ("All models in cooldown — waiting …") vs force-retry ("…, retrying …") narrations are now asserted separately, in both the new test file and the strengthened existing collapse test |
| L1262-1267 retried-narration block (repetition_loop / truncated_length) | 7 (6 killed) | `test/cooldown-collapse-retried-narration.test.ts`: the collapse retry's result is driven through the REAL consumeWithDetection (scripted `done.reason 'length'` / degenerate-repetition text) and both narrations plus the non-matching-reason case are asserted |

Red evidence (git-stash method, observed before landing): guard `<=` -> `>`
(wait -> force flip), narration guard -> `if (true)`, and the emptied
truncation string each turned the corresponding test RED against the mutated
tree. Survivors in these two clusters are identity mutants at the tested
boundary (`<`/`!=`/`>= 0` behave identically for `bestSecs*1000` 2000 vs
`waitMaxMs` 4000) plus the `\n\n` trailing-newline literal — they need
boundary scenarios (bestSecs*1000 == waitMaxMs) or duration assertions, which
are follow-up rounds, not free fixes. Next clusters by size: the
breaker-dead-end wait guard (L1107), the dynamic-HINT match lines (L465/L549).

## Nightly R4 (2026-11-04) — stream orchestrator after the Laya merge, slice 1 (`groupStream`)

> Run 41817385588, `main` @ `fde54f8` (first nightly after the merge and the hygiene PRs). `src/stream-orchestrator.ts`: 1084 mutants, 420 killed, **663 undetected** (449 survived, 214 NoCoverage), score 38.7 %. `metrics.ts` 76 and `routing.ts` 77 undetected are the already-ledgered remainders. Plan: `docs/plans/2026-11-04-orchestrator-mutation-triage.md`; numbers: `docs/research/2026-11-04-orchestrator-mutation-r4.md`; dataset: `docs/mutation-data/nightly-r4.json` (slice 1 only).

| region | lines | undetected | slice |
| --- | --- | --- | --- |
| `groupStream` | 305–643 | 272 | **1 (this section)** |
| `driveStream` | 644–1347 | 337 | 2 |
| helpers, breaker narration | 49–180 | 49 | 3 |

### Slice 2 recheck result (driveStream)

> Run of 2026-11-05: 642 mutants via the standalone one-file instrumenter (`scripts/mutation-instrument-one.ts`), rechecked with `scripts/mutation-recheck.ts`. **313 killed, 325 survived, 4 unconfirmed — all 329 triaged 2026-11-05 (see `Slice 2 triage` below).**

| category | count | evidence |
| --- | --- | --- |
| KILLED by the existing suite, recheck-confirmed (no test added in this slice) | 313 | `scripts/mutation-recheck.ts`: kill observed on the mutated tree and confirmed alone on the mutated tree and baseline. Killer files per mutant are in the result data (`docs/mutation-data/slice2-driveStream.json`) |
| UNCONFIRMED — RESOLVED 2026-11-05 (see `Slice 2 triage` below) | 4 | 871 and 1059 are REAL GAPs (empirically survive the full suite on current main); 1060/1061 are EQUIVALENT (defensive cleanup, no observable) |
| TRIAGED 2026-11-05 (verdicts in the `Slice 2 triage` section below) | 325 | 205 REAL GAP (follow-up red-first tests; concrete sketches in `docs/mutation-data/slice2-triage/`), 118 EQUIVALENT, 1 FALSE SURVIVOR (1034), 1 REDUNDANT (741 — dead store removed per AGENTS.md §7) |

### Slice 2 triage (2026-11-05)

Method: four parallel reading passes (one per region) against the instrumented
tree `c101b27` — the tree `docs/mutation-data/slice2-driveStream.json` was
produced from — cross-checked against then-current main. Every claim of
"already covered / false survivor" was then CHECKED EMPIRICALLY: the mutant
was hand-applied to a pristine copy of main (`9c57cda`) and run against the
targeted test file and the full suite. The per-cluster inventory with test
sketches is `docs/mutation-data/slice2-triage/{pre,core,probe,collapse}.md`
(each file carries a correction header where an agent claim did not hold).

**Empirical corrections (hand-applied mutants, full-suite runs on `9c57cda`):**

| mutant | claim | empirically |
| --- | --- | --- |
| 669, 670 | "already killed by `rate-limit-wait.test.ts` — false survivor" | **DISPROVED — REAL GAP.** Survive the full suite. The divergence is state-level only: a successful wait-retry records a bogus `recordStreamFailure(ref, 'undefined')` and skips `recordOk`; the "still failing" narration and the post-terminal cascade are invisible in the event stream (the proxy already got `done`; the next candidate's `tryStream` skip leaves no trace). Kill needs a state-observation test (cooldown/session-errors on the next turn). |
| 871 (unconfirmed) | "already rejected by `classifier-replay.test.ts`" | **DISPROVED — REAL GAP (thin).** Survives the full suite. The reachable divergence needs a walk that exhausts candidates with `allErrors` empty — every skip path pushes an error, and empty candidate lists are handled at resolve level (a `min_gdpval`-empty group falls back before the walk), so no fixture was found in spot-checks. |
| 1034 | "ALREADY COVERED (stale survivor)" | **CONFIRMED — FALSE SURVIVOR.** Killed by the full suite on current main: 18 failures (5 files), timeout-based (the mutant waits real seconds on every collapse). Ledgered as killed, no test needed. |
| 1059 (unconfirmed) | TESTED-idea (abandons the live retry stream) | **CONFIRMED — REAL GAP.** Survives the full suite: mock streams do not honor abort signals, so the aborted retry still delivers its content. Kill needs a signal-respecting fixture. |
| 1060, 1061 (unconfirmed) | EQUIVALENT (defensive cleanup) | **CONFIRMED — EQUIVALENT.** Survive the full suite, consistent with the reading: `target` null means no stream was ever opened; the abandon would only abort an unused controller. |
| 659 | UNSURE (unclear mutated expression) | **RESOLVED — REAL GAP (thin).** The mutant is the INVERTED `if (!retryTarget) retryAttempt.abandon()` guard (abandons the LIVE retry stream right after a successful open) — the wait-retry twin of collapse 1058/1059; same signal-respecting-fixture caveat. |
| 1137–1141 | UNSURE (defensive catch, likely unreachable) | **RESOLVED — EQUIVALENT (defensive), no §7 removal.** `consumeWithDetection` never throws by contract (`test/drive-stream-never-rejects.test.ts`); the catch stays as the never-rejects guard. |

**Verdict totals (325 survivors + 4 unconfirmed):**

| verdict | count | notes |
| --- | --- | --- |
| REAL GAP (follow-up red-first tests) | 205 | sketches per cluster in `docs/mutation-data/slice2-triage/`; the four highest-value clusters: retry-fails-again family (~15), fallback-cascade e2e (5), breaker-on-thrown-errors (4), larger-candidates filter (4) |
| EQUIVALENT | 118 | rationale per line in the region files — mostly narration/log text (open decision 2), defensive guards subsumed by neighboring conjuncts, and state-only reason strings |
| FALSE SURVIVOR | 1 | 1034 — killed by the full suite on current main |
| REDUNDANT (removed per AGENTS.md §7) | 1 | 741 — `pushError` dead store on the genuine-overflow path (the walk returns right after the terminal `pushStreamError`, so the `allErrors` entry is never consumed); removed in the triage commit |

The 205 REAL GAPs are dominated by user-visible narration/reason strings
(cheap to pin once the fixture exists) and by recorded-state divergences
(`recordOk`/`recordStreamFailure`/`observeFailure` seams) that need
state-observation tests rather than event-stream assertions. The test round is
the follow-up batch; per the plan's open decision 1, behaviours the
Virtual-Models spike might replace get characterisation pins only.

### Slice 2 test round (2026-11-06)

The follow-up batch for the 205 REAL GAPs. Three new test files/sections, each
case written against the observable the mutant changes and then verified by
re-running the mutant:

| file | tests | cluster (triage file) |
| --- | --- | --- |
| `test/drive-stream-cascade-pins.test.ts` (new) | 10 | fallback-cascade head, context-overflow short-circuit, all-behind-breaker probe gate, larger-candidates filter, compaction headline (`probe.md`, `core.md` C) |
| `test/cooldown-collapse-retried-narration.test.ts` (+6) | 9 total | wait-vs-force-retry guard, wait duration, shortest-cooldown tie-break, throwing retry, live winner signal, no aggregate after recovery (`collapse.md` A/B/D/E/F/G) |
| `test/walk-skip-reasons.test.ts` (new) + 1 case in `test/ollama-fallback-skip-when-down.test.ts` | 4 | pre-flight skip reasons (breaker seconds, ollama probe, context window) and the thrown-open narration (`pre.md` D/E/F/G/H) |
| `test/rate-limit-wait.test.ts` (+4) | 9 total | post-wait retry: the grace period after the reset, one wait per walk, `recordOk` after a successful retry, a throwing retry (`core.md` A) |

**Empirical verification (hand-applied mutants from the instrumenter report,
targeted file only, baseline green in the same copy):**

| verdict | mutants (line on current main) |
| --- | --- |
| KILLED by the new tests | 1149/1152 filter + narration: 719, 726, 728, 729, 742, 743, 744, 745, 749 · wait-retry: 1067 (`!rateLimitWaitUsed`→`rateLimitWaitUsed`, `resetInMs <= waitMaxMs`→`>`), 1068 (`rateLimitWaitUsed` `true`→`false`), 1077 (`resetInMs + 2000`→`- 2000`) · collapse: 1487 (`<`→`<=`), 1504 (`&&`→`\|\|`, `>0`→`<=0`, `<=`→`<`, `*1000`→`/1000`), 1512 (`+2000`→`-2000`, `*1000`→`/1000`), 1532 (`!target`→`target`, abandon removed), 1544 (`result.ok`→true/false), 1549 (`=== 'aborted'`→`!==`), 1550 (`&&`→true, `===`→`!==`) · pre-flight: 912 (max→min, `/`→`*`, `-`→`+`), 913/924/936/970 (reason and narration strings emptied), 952 (`\|\|`→`&&`) |
| still surviving — EQUIVALENT in reachable states | 720 (`slice(i+1)`→`candidates`: the overflowing ref is on cooldown by then) · 1043/1044 and 1067 `waitMaxMs > 0`→`true`/`>= 0` (with a cap of 0 the second conjunct is false anyway) · 1067 `resetInMs > 0`→`>= 0` (a reset exactly at "now" is not constructible) · 1069 (`resetInMs / 1000`→`* 1000`: `waitSecs` only feeds the narration number) |
| still surviving — needs a different fixture | 1070 / 1082 / 1084 (abandon and `retrySucceeded` on a null retry target: need a signal-respecting stream, same class as 1059) · 1071 (`if (target)`→`true`: needs a wait-branch retry that returns null) · 1089 (`observeFailure` on a non-`provider_error` retry: needs blocklist state observation) · 751 (compaction message without detail: needs a `context_overflow` with a falsy detail) |

Method note: `scripts/mutation-recheck.ts` was used for the first region
(128 mutants, 50 killed by the cascade/overflow/breaker tests) but proved too
slow for the collapse region — a few mutants make the duration test sleep into
the 30 s test timeout / the 180 s run timeout, and each such mutant costs two
full timeouts. Those mutants were applied individually from the instrumenter
report and run against the targeted file, which is the same kill criterion
(file red on the mutated tree, green on the identical baseline copy).

Not covered yet (the rest of the 205 REAL GAPs): the abort-during-retry case
(`core.md` A), the repetition/truncation main-loop narrations (`core.md` D/E),
the paid rate-limit labels (`core.md` F), the recorded-state seams
(`recordStreamFailure`/`observeFailure`), the local-slot release after a
wait-retry (`core.md` A, needs the ollama mock), and the remaining narration
lookahead guards (`pre.md` D).

### Slice 1 verdicts (272)

| category | count | evidence |
| --- | --- | --- |
| REAL-KILLED by `test/orchestrator-hint-wiring.test.ts` (74 tests) | 257 | `scripts/mutation-recheck.ts --tests` against the pristine `fde54f8` tree: each kill observed on the mutated tree and confirmed alone on mutated tree and baseline |
| EQUIVALENT | 15 | rationale per row in the dataset |

What was missing: the explicit `HINT: <group>` and `HINT: <model>` branches (lines 423–580) were almost entirely **NoCoverage** — nothing drove a pinned model or group through the orchestrator. Also unpinned before: the classifier call wiring (`findModel`, `completeSimple`, `hasConfiguredAuth` fail-open, cloud-fallback strictness, pins), escalation versus category, the tool follow-up gate, the decision lines in `router.log`, and the total-failure path.

Equivalents, by reason: junk-array fallbacks (`?? []` → `['Stryker was here']`, lines 430/499); throws caught by the enclosing try/catch with only the log text differing (352, 594); conditions implied by the one beside them (425, 463, 478 `ref === shortName`, 517 ×2); idempotent guards (533 `isExcluded` with undefined rules, 466 `includes('')`, 465 overwritten initial value); end anchor-only regex (311).

Method as in R2/R3. Not done: a full-suite recheck of the 15 equivalents (the verdicts rest on reading the code, like R1/R2).

## Slice 2 test round, batch 3 (2026-11-06) — cluster H (thrown streams)

Scope: `core.md` cluster H (the `catch (streamError)` block of the walk). Test file:
`test/drive-stream-thrown-streams.test.ts` (2 tests, characterisation of the soft path).

Verified (mutant applied by hand to `src/stream-orchestrator.ts`, file red on the mutant, green on the original):
- the `stream error` prefix of the `stream_threw` narration: killed by the narration test.

Findings that change the triage rows:
1. **The cluster H catch block is not reachable through a throwing stream.** `src/stream-proxy.ts` (`stream_threw`) catches a throw during consumption and returns a soft failure; a synchronous throw from `streamSimple` is narrated by the walk as `Trying next model (… unavailable: …)`. The `catch (streamError)` runs only when a recording seam (`pushError`, `recordStreamFailure`, `observeFailure`, `observeProviderFailure`, `narrateBreakerOpen`) throws after a result came back. Mutants 847–858 and 860 stay open: they need a fixture in which a recording seam throws. They are not killed by stream fixtures.
2. **Open design question (owner):** a thrown stream is not provider-breaker evidence. `stream_threw` is absent from the D1 evidence kinds (ADR-0026: empty_response, empty_timeout, stall_timeout, provider_error), so three throws from one provider do not open the breaker and the fourth candidate is still tried. The test for that behaviour was dropped rather than pinned; decide whether a throw should count, and if so record it in a new ADR.

Not touched in this batch: cluster A (abort during the retry, local slot release, late-event leak), cluster C (context-window persistence 918/919, candidate filter 713/717/722), cluster D (749/751/752). Clusters E, F and G are equivalent per the triage. `docs/mutation-data/slice2-driveStream.json` is the baseline from before batches 1 and 2: its `result` column does not reflect those kills, and its line numbers predate the pinned-turn fix (PR #115). Re-instrument before the next batch.

### Cluster H follow-up: seam-throw fixture (2026-11-06)

`test/drive-stream-seam-throw.test.ts` (4 tests) makes the provider-breaker store throw once per ref (mocked `recordProviderFailure`, empty-response evidence write only), which is what drives the walk into `catch (streamError)`. Verified by hand-applied mutants (file red on the mutant, green on the original):
- `observeProviderFailure` guard of the catch path → `false`: killed (transport-shaped seam error must open the breaker).
- `narrateBreakerOpen` removed from the catch path: killed.
- `error: ` prefix of the catch narration emptied: killed.
- `ctx.recordStreamFailure(ref, 'provider_error', …)` removed from the catch path: **survives**. Its observable effect is the session-error buffer entry, which this fixture does not read; the cooldown comes from `observeFailure`. Needs a fixture that reads `session_errors`.

Correction to the batch 3 note above: after the catch block both candidates are in cooldown, so the walk ends in the shortest-cooldown force-retry and the aggregate error only shows that last round; the catch path's `pushError` text is therefore not visible there (mutant 848 stays open).

Resolution of the batch 3 breaker question (2026-11-06): a thrown stream is breaker evidence when its text is connection/5xx-shaped (ADR-0029). The dropped three-strike test is now `test/drive-stream-thrown-streams.test.ts`.

## Slice 3 triage (2026-11-06) — helpers of `src/stream-orchestrator.ts`

Scope: lines 40–217 — `openCandidateAttempt` (abort plumbing), `extractContextWindowFromError`,
`emptyResponseLabel`, `breakerEvidencePhrase`, `narrateBreakerOpen`. The plan's table said 49
mutants for lines 49–180; the instrumenter finds **65** on `main` at `d5aad68` (the region now
also covers `narrateBreakerOpen`, lines 191–217). All 65 were `NoCoverage` in the instrumenter
report; this is the first recheck of the region.

Method: `scripts/mutation-recheck.ts` twice, both against a pristine worktree of `d5aad68`
(`/tmp/s3-tree`). First pass with the 11 files that name these helpers
(`--tests cooldown-collapse…,drive-stream-*,overflow-try-larger,provider-breaker-orchestration,
provider-watchdog-integration,stream-failure-termination,walk-skip-reasons,
consolidated-stream-error-pins`): **25 killed**. Second pass, the 40 left, against the full
suite: **5 more killed** (`subcall-scope-isolation` 55, `overflow-output-reserve` 62,
`stream-abandon-and-text-scan` 63, 67 ×2). **35 genuinely alive.**

A first attempt aborted with "the unmutated tree is not green": `test/no-external-references.test.ts`
runs `git ls-files`, so the tree must be a git worktree, not a `git archive` extraction.

### REAL GAP — cluster A: no test ever passes an outer `signal` (9 mutants)

`openCandidateAttempt` exists because claude-bridge only cancels its SDK query on
`options.signal` abort (2026-09-27 incident). The suite checks that an abandoned candidate's
signal IS aborted (`test/stream-abandon-and-text-scan.test.ts`), but **no test passes an outer
signal into `driveStream`**, so the whole propagation block (lines 57–59, 66, 68) never runs:

| line | mutant | effect |
| --- | --- | --- |
| 56 | `() => undefined` | the caller's abort no longer reaches the candidate — the 2026-09-27 burn returns |
| 57 | `if (outer)` → `false`, `{}` | no listener at all |
| 58 | `if (outer.aborted)` → `false`, `abort(…)` → `;` | an already-aborted caller does not stop the attempt |
| 58 | `if (outer.aborted)` → `true` | EVERY candidate is aborted at creation |
| 59 | `'abort'` → `''` | the listener is registered for an event that never fires |

One test file kills all nine: drive `driveStream` with an outer `AbortSignal`, (a) abort it
mid-stream and assert the candidate's signal is aborted, (b) pass an already-aborted signal and
assert the walk does not open a stream, (c) assert a live outer signal leaves the candidate's
signal un-aborted.

### REAL GAP — cluster B: `context_overflow` without a detail (1 mutant)

Line 89, `if (!detail) return null` → `false`: `detail.match` then throws on `undefined`, and the
walk's `catch (streamError)` turns that into a stream error instead of the candidate filter. Needs
a `context_overflow` result with a falsy `detail` — the same fixture the slice-2 row for mutant 751
asks for.

### REAL GAP — cluster C: the breaker evidence phrase (12 mutants)

`breakerEvidencePhrase` is asserted nowhere: the existing tests only check `looks wedged` and its
count (`test/drive-stream-seam-throw.test.ts`, `test/drive-stream-thrown-streams.test.ts`). Alive:
the whole body (172), the `KIND_PHRASE` table (173) and its four phrases (174–177), the
uniform-vs-mixed branch (180 ×5), the `Math.max(1, …)` floor and the `/ 1000` (181 ×2), and the
returned template (182). One parametrised test over the four evidence kinds plus one mixed-kind
case kills all twelve.

### REAL GAP — cluster D: breaker narration texts (2 mutants)

Line 206 (the cloud advice `check the provider/extension …`) and line 208 (the whole
`[router] <provider> looks wedged: <evidence> — skipping its models …` template). The seam-throw
fixture asserts `looks wedged` only, so both survive.

### EQUIVALENT (11 mutants, reason per row)

| line | mutant | why it cannot be observed |
| --- | --- | --- |
| 56 | `outer?.reason` → `outer.reason` | the listener is only registered when `outer` is set |
| 59 | `{ once: true }` → `{}` / `{ once: false }` | one abort per candidate; a stale listener fires once more into an already-aborted controller |
| 66 | `'abort'` → `''` in `removeEventListener` | same: the leftover listener calls `abort()` on an aborted controller |
| 67 | `!controller.signal.aborted` → `true` | `abort()` on an aborted controller is a no-op |
| 68 | abort reason `''` | diagnostic text only, no branch reads it |
| 96 | `\|\|` → `&&` | with one regex missing, the other parse is `NaN` and line 99 returns null |
| 99 | `\|\|` → `&&`, `!cw && !req`, → `false` | needs both regexes to match and `parseInt` to yield 0/NaN — not constructible from a provider message |
| 203 | `'several distinct models failed'` → `''` | unreachable: both call sites run right after `observeProviderFailure` returned true, which requires live evidence in the window |

### Slice 3 test round (done 2026-11-08)

24 mutants, four small test additions — all landed and verified (see
"Slice 2 test round, batch 4 + slice 3 (2026-11-08)" below): the outer-abort file
(cluster A, `test/outer-abort-chaining.test.ts` — 7 of its 9 mutants killed, 2
equivalent), the detail-less `context_overflow`
(cluster B — EQUIVALENT, see the round's note), a parametrised `breakerEvidencePhrase`
test (cluster C, `test/breaker-evidence-narration.test.ts`), and the two narration
assertions (cluster D, same file). Nothing here depended on the virtual-models
decision: the spike showed the in-request failover stays
(`docs/research/2026-11-06-virtual-model-spike.md`), so these helpers stay as well.

## Slice 2 test round, batch 4 + slice 3 (2026-11-08)

Closes the four open slice-2 batch-4 clusters and all four slice-3 clusters —
49 mutants killed (28 batch 4 + 21 slice 3), 5 confirmed equivalent (671, 658,
both openCandidateAttempt equivalents, the detail-less overflow). Six new
test files plus one describe in an existing file; every mutant below was applied by
hand to `src/stream-orchestrator.ts` (pristine backup `/tmp/so-pristine.bak`), the
named file observed RED on the mutant and GREEN on the original.

**Lookahead guards (pre.md cluster D, mutants 498–503)** —
`test/ollama-fallback-skip-when-down.test.ts` (new describe; the file already mocks
ollama-utils and the `ollamaMockFiles` ratchet forbids a new mock file, so the
walk-level tests live there). Walk-level harness (`test/helpers/walk-stub-ctx.ts`):
the real `driveStream` over explicit candidates — the full-stack pool sorts cost-0
ollama models to the FRONT, which is exactly the order the fixture must not have.
Killed: 498 (breaker check dropped), 500 (ollama check dropped), 501 (`&&`→`||`),
502 (`startsWith`→`endsWith`), 503 (empty prefix).

**Repetition/truncation narrations (core.md cluster D, mutants 749/751/752)** —
`test/walk-narration-pins.test.ts` (walk-level). Killed: 749 (branch dropped), 751
(narration text emptied), 752 (whole block emptied — the first hand-run only emptied
the first two statements and survived; the real mutant empties the whole block).

**Wait-retry abort/slot family (core.md cluster A, mutants 659–694)** —
`test/rate-limit-retry-abort.test.ts` (full-stack, one session for all turns).
Killed: 659 (inverted null-target guard — the retried stream itself is aborted),
660/661/662 (null-target abandon dropped/always/never), 663 (`if (retryTarget)`→
`if (true)` — the null-deref surfaces as a spurious "— error:" narration), 666
(`retrySucceeded` starts true — a timed-out retry is never abandoned), 670 (success
block emptied), 672 (`recordOk` dropped — the hits counter never resets and the
third rate limit escalates to the 60 s backoff), 674 (aborted retry falls through —
the armed 30 s soft cooldown blocks the next turn), 689 (whole retry finally
emptied), 692/693 (the finally abandon dropped), 694 (the retry-finally slot
release dropped — a local model's leaked slot refuses the next turn's retry,
cap 2: the MAIN attempt's slot is only released in the main finally, AFTER the
wait block). EQUIVALENT, confirmed: 671 (abandons an already-completed retry —
no-op on a finished controller) and 658 (null-vs-undefined target).

**Context-window persistence (core.md cluster C, mutants 706/707/708, old
918/919)** — `test/overflow-window-persistence.test.ts`. The registry entry is
mutated in place, so the fixture object itself is the persistence proof — the
next-turn skip alone would NOT distinguish, because the soft failure also puts the
model on a cooldown that skips it anyway. Killed: 706 (`if (errInfo)`→`if (false)`),
707 (block emptied), 708 (the `updateModelContextWindow` call dropped).

**Overflow candidate filter (core.md cluster C, mutants 713/717/720/722)** —
`test/overflow-larger-candidates.test.ts`. One fixture kills all four: pool order
small → boundary → tiny → unknown → big (gdpval), a parseable overflow on `small`
(minNeeded 200,123), a boundary model with window EXACTLY minNeeded, a too-small
model that still passes its own pre-flight, and an unknown-window model. Killed:
713 (filter neutralized — `tiny` is attempted), 717 (`true ||` — same), 720
(`!cw`→`cw` — the unknown-window model is starved), 722 (`>`→`>=` — the boundary
twin is attempted next).

**Outer-signal chaining (slice 3 cluster A, openCandidateAttempt — all nine
mutants of the triage table)** — `test/outer-abort-chaining.test.ts`. Killed:
the listener body `() => undefined` (the 2026-09-27 burn returns),
`if (outer)`→`if (false)` and `if (outer) {…}`→`if (outer) {}` (no chain
listener), `if (outer.aborted)`→`if (false)` and its `abort(…)`→`;` (an
already-aborted caller burns the attempt), `if (outer.aborted)`→`if (true)`
(every candidate aborted at creation), the listener event `'abort'`→`''`
(never fires), and both reason-forwarding drops (`controller.abort(outer?.reason)`
→`controller.abort()` in the listener, `controller.abort(outer.reason)`→`controller.abort())`
at creation — the assertions pin the caller's REASON, not only `.aborted`).
EQUIVALENT, confirmed: `{ once: true }`→`{}` (one abort per candidate; a stale
listener fires once more into an already-aborted controller) and
`outer?.reason`→`outer.reason` (inside the listener `outer` is always defined —
the listener is only registered `if (outer)`). Review-round hardening
(Sourcery, PR #123): the consume hangs in a test-controlled deferred instead of
a 400 ms timer — a timed consume lets the walk's finally abandon the attempt
under event-loop delay and makes the assertions vacuously pass.

**Breaker evidence phrase + narration (slice 3 clusters C and D)** —
`test/breaker-evidence-narration.test.ts` (walk-level; the candidate fails with
`provider_error` and `observeProviderFailure` returns true — the narrating call
site; the pre-flight breaker skip does NOT narrate). Killed: the whole phrase body,
the KIND_PHRASE table and each of its four phrases (parametrized over the four
evidence kinds), the uniform-vs-mixed condition (→`true`/`false`/`!==`), the
`Math.max(1, …)` floor and the `/ 1000` (a sub-second span must floor at
"within 1 s"), the returned template, the cloud fix hint (line 206) and the whole
narration sentence (line 208). Review-round hardening (Sourcery, PR #123): the
clock is frozen (`vi.setSystemTime`) — the evidence spans are measured against
`Date.now()` at narration time, so a paused runner could turn "within 5 s" into
"within 6 s"; and the fix-hint assertion pins the FULL sentence up to the
trailing blank line, so provider-specific advice appended after the generic
hint (ADR-0025) fails it — red-verified by hand-appending ` Or switch to Ollama.`.

**Detail-less `context_overflow` (slice 3 cluster B, 1 mutant): EQUIVALENT.** The
mutant (`if (!detail) return null`→`if (false)`) needs a `context_overflow` result
with a falsy detail; both overflow paths in `src/stream-proxy.ts` set a non-empty
detail text, so the state is unreachable in production.

Fixture findings worth keeping:
- A fresh `session_start` per turn RELOADS persisted state from disk, so a
  per-turn-session harness reads a stale snapshot (an in-memory `recordOk` deletion
  only reaches disk on the next save). Multi-turn fixtures must share ONE session —
  the real shape anyway.
- `recordOk` (limit-glue) resets the rate-limit hits counter AND the model-health
  streak; the 429 cooldown itself (`cooldown_until`) is NOT cleared by it.
- The wait-retry of a LOCAL model needs TWO concurrency slots: the main attempt's
  slot is released only in the main finally, AFTER the wait block.
- Near-reset fixtures must compute the reset per INVOCATION (`rateLimitNearReset`
  in `test/helpers/rate-limit-fixtures.ts`); a reset baked at setup time is in the
  past by the next turn, the parse returns undefined and the walk cascades instead
  of waiting.

Fixture-level review fix (Sourcery, PR #123): the scripted registry's
`streamSimple` mock now resolves the model by provider AND id — two providers
can serve the same model id, and the id-only lookup would script the first
provider's ref for both. Behavior-preserving for the existing fixtures (their
ids are unique); the wait-retry kill family was re-verified after the change
(all 13 mutants still killed).

Ratchet interactions resolved on the way (both ratchets only shrink): the third
copy of the walk-level ctx stub tripped `repeatedBlocks` (30→33) → extracted
`test/helpers/walk-stub-ctx.ts`; the second ollama mock file tripped
`ollamaMockFiles` (27→29) → the local-slot test uses `lm-studio` (local slot,
no daemon guard) and the lookahead tests moved into
`test/ollama-fallback-skip-when-down.test.ts`. The shared
`test/helpers/rate-limit-fixtures.ts` itself re-tripped `repeatedBlocks` (its
registry preamble and base config mirrored `rate-limit-wait.test.ts` and
`stream-abandon-and-text-scan.test.ts`) → the helper's registry is a named const
and `rate-limit-wait.test.ts` now imports the shared `rateLimitBaseCfg`
(`rate_limit_wait_max_ms` stays per-test — the shipped default is 120 s).
Back to 30 / 27 with `rate-limit-wait` genuinely deduplicated.

Still open after this round: the cluster H leftovers (848 — the catch path's
`pushError` is only visible via `session_errors`; 847–858/860 need a
seam-throw fixture that reads `session_errors`), the blocklist seam 677–683
(expensive multi-turn fixture), and 871 (thin: a silent-skip-without-reason
candidate). The 205 slice-2 real gaps are now down to these plus the batches
already ledgered; re-instrument before the next batch
(`docs/mutation-data/slice2-driveStream.json` predates PR #115).

## Slice 2 leftovers round: the thrown-stream and blocklist seams (2026-11-08)

Closes the last open slice-2 real gaps. The stale IDs (`slice2-driveStream.json`
predates PR #115) were re-located by CONTENT against current main, per the
"re-instrument before the next batch" note — the round therefore kills the
REGIONS the triage named, hand-verified mutant-by-mutant (23 mutants, 23
killed), not a renumbered report:

- **Cluster H — a stream CONSUME that rejects** (`test/thrown-stream-blocklist-seams.test.ts`,
  "a stream CONSUME that rejects lands in the loop catch"): the loop `catch`
  was never driven by a rejecting `consumeWithDetection` (the existing breaker
  fixtures use empty/error-EVENT streams). Killed: the catch block emptied
  (`{}`), `pushError`, `observeFailure`, `recordStreamFailure` (the
  `session_errors` seam — asserted via the mock's call args, which is the
  same observable the "fixture reading session_errors" sketch wanted),
  `observeProviderFailure`→false, `narrateBreakerOpen`, the narration push,
  and `sanitizeForLog` turned off.
- **The thrown-OPEN seam** (same file, "a stream OPEN that throws"): a
  rejecting `tryStream` lands in the `.catch` handler, a DIFFERENT code path
  with its own mutants — killed: `pushError`, `recordStreamFailure`,
  `observeProviderFailure`/`narrateBreakerOpen`, the "Trying next model"
  narration push.
- **The blocklist observer gates**: the main-loop
  `reason === 'provider_error' && detail` gate (`&&`→`||`, `===`→`!==`,
  `→true`) and its post-wait-retry twin (`===`→`!==`, `→false`, `→true`).
  The triage's "expensive multi-turn fixture" turned out unnecessary: the
  observable is the `observeFailure` call itself (args + count), which a
  single scripted walk pins; the blocklist module's own streak/Tier-2
  behavior is unit-tested in `test/model-blocklist.test.ts`.
- **The silent-skip path (871)**: `if (why)` (→true/→false), the
  `why ? String(why) : undefined` detail (both directions), and the
  `openFailureText === undefined` guard (→false) — the "silent skip without
  a skipReason" candidate the triage called thin.

**Boyscout fix found BY the round (AGENTS.md §7):** the thrown-open narration
printed the RAW error message — `> [router] Trying next model (ref unavailable:
Connection error sk-live-…)` — while the consume-catch narration sanitizes
(`sanitizeForLog`). A provider exception can quote request headers or auth
material, and the narration is user-visible transcript. Fixed in the same
commit; red evidence is the "sanitizes credentials out of the open-failure
narration" test (red on pristine, green with `sanitizeForLog(errorMsg)`).

Verdicts for the previously-EQ entries stay as ledgered (851/856/857/858/860 —
reason-metadata and narration-text literals). **The 205 slice-2 real gaps are
now fully closed** — every mutant is killed, ledgered equivalent, or removed
as dead code. Remaining low-priority confirmations: metrics.ts (73) and
routing.ts (54) nightlies remainders (likely equivalents; confirm before
spending a round).

## Nightly N11 (2026-11-08) — metrics.ts / routing.ts remainders

> Run 42362620882, `main` @ `daa9623`: score 84.2 %, 2993 mutants. The
> remainders of the two files were 74 (`metrics.ts`) + 74 (`routing.ts`)
> undetected mutants. 89 were already ledgered EQUIVALENT
> (`nightly-r1/r2/r4`), leaving **59** (56 new, 3 rechecks of earlier
> verdicts). Dataset: `docs/mutation-data/nightly-n11.json`.

Method: the 59 were applied by byte range to a pristine copy of the nightly
commit and rechecked against the FULL suite
(`scripts/mutation-recheck.ts --jobs 4 --max-workers 3`).

| outcome | count | evidence |
| --- | --- | --- |
| killed by the existing suite (the earlier "survivors" were stale or partial-suite artefacts) | 10 | `metrics.ts` #135, `routing.ts` #805, #1066-1071 (group constant list), #1149, #1166 |
| survives the full suite, EQUIVALENT | 22 | reasons per row in the dataset: dead `?.`/`?? []` guards, JS coercions (`null < n`, `undefined > 0`), early returns subsumed by the callee |
| survives the full suite, REAL gap — pinned | 27 | `test/mutation-n11-remainders.test.ts`; every mutant hand-applied to `src` and observed dead (27/27) |

The 27 real gaps: the registry `contextWindow` fall-through (positive-number
guard), null entries in `capability_profiles`, the `gdpval_provenance` mirror
kept when a cache omits the field, the EWMA blend from the second stream on
(latency and throughput), `min_score: 0` meaning "no floor",
`min_gdpval_pct` with no scored model, the health-aware fallback cascade
(unhealthy primary skips unhealthy fallbacks; empty primary still takes an
unhealthy first fallback), the lazy `pool` property descriptor, the five
fields of the decision-time pool record (`limited`, `paced`, `cost: null`,
score only for `best`, score follows `score_by`), `detectGroup`'s last tier
(`design`) and the `why` column of a plain GDPval `best` group.

**Boyscout fix found BY the round (AGENTS.md §7):** `getM` read
`cfg.model_metrics[ref]` unguarded while its own cache branch and
`updateMetrics` use `?.` — a config without a `model_metrics` block crashed
the first metrics update. The pin is red on pristine (TypeError), green with
`cfg.model_metrics?.[ref]`.

With this round the `metrics.ts` / `routing.ts` remainders are closed: every
undetected mutant is killed, ledgered equivalent, or covered by a pin.

## Nightly state (2026-11-13)

> Run 43413190826, `main` @ `70aefd8`: score **86.93 %** (3089 mutants:
> 2686 killed, 354 survived, 50 no coverage; 23.05 tests per mutant).
> By file: `metrics.ts` 90.35 %, `routing.ts` 95.03 %,
> `stream-orchestrator.ts` 77.44 %.

The score has been identical since run 42471132727 (2026-11-08): none of the
three scope files changed after the N11 round and the slice closures, so the
nightly's incremental mode reuses the stored results — a change to a scope
file is the next triage trigger, and the run after it reports only the
changed regions. The `survived` rows are the mutants the slice rounds and
N11 ledgered as EQUIVALENT (each with its reason in the round's dataset) —
not new findings. The no-coverage rows are the regions the rounds recorded
as undriven by any test (see the slice sections); nothing in this entry
re-triages them. No triage is open as of this entry.

## Closure record: classification/HINT triage (moved from TODO.md, 2026-11-13)

The text below is the closed TODO entry as it stood on `main` before this move, kept verbatim so the measurements (baseline, slice counts, round totals) stay on record. Nothing in it was re-measured.

### **Post-spike-merge mutation triage: classification/HINT region in stream-orchestrator — CLOSED 2026-11-08** (owner-mandated 2026-10-15; kept as the record)

> **Status 2026-11-08:** slice 1 done (257/272 killed, 15 equivalent). Slice 2
> (`driveStream`) triaged 2026-11-05: of 329 non-killed mutants, 205 REAL GAP
> (sketches in `docs/mutation-data/slice2-triage/`), 118 EQUIVALENT, 1 false
> survivor, 1 dead store removed. Slice-2 test round: batches 1–3 (2026-11-06,
> 34 mutants verified killed) plus batch 4 (2026-11-08: lookahead guards
> 498–503, repetition/truncation narrations 749/751/752, the wait-retry
> abort/slot family 659–694, context-window persistence 706–708, the overflow
> candidate filter 713/717/720/722 — 28 killed, see
> `docs/mutation-triage.md`). Slice 3 (helpers) triaged 2026-11-06 and its test
> round is done 2026-11-08 (outer-abort chaining 7 of 9 killed / 2 equivalent,
> breaker evidence phrase + narration 14 killed; the detail-less overflow
> verdicted EQUIVALENT — production unreachable). Round total: 49 killed, 5
> equivalent; the Sourcery review round on PR #123 hardened the fixtures
> (deferred consume, frozen clock, reason pins, provider+id lookup) with all
> kills re-verified. CLOSED 2026-11-08 (PR #129): the cluster H leftovers
(the consume-reject catch path — the first fixture for it, the existing
breaker fixtures all use error-EVENT streams), the thrown-OPEN seam (a
rejecting tryStream is a different code path with its own mutants), the
blocklist observer gates (main loop + post-wait-retry twin — the "expensive
multi-turn fixture" was unnecessary, the observable is the observeFailure
call itself), and the silent-skip path (871). 23 mutants hand-verified
killed (`test/thrown-stream-blocklist-seams.test.ts`, ledger in
`docs/mutation-triage.md`); a boyscout fix rode along (the thrown-open
narration printed raw provider text — now sanitized like the consume-catch
narration). The 205 slice-2 real gaps are fully closed. The metrics.ts /
routing.ts remainders are closed too (nightly N11, 2026-11-08: 59 triaged —
10 killed by the suite, 22 EQUIVALENT, 27 real gaps pinned in
`test/mutation-n11-remainders.test.ts`). Plan:
> `docs/plans/2026-11-04-orchestrator-mutation-triage.md`.

Baseline (nightly runs 38537058246 + 38704671387, both main @ 6f4ac08, i.e.
the first nightly with the v2-r3 taxonomy): 3-file scope (stream-orchestrator,
metrics, routing), 2784 mutants, score **69.94 %** — 1947 killed / 573
survived / 264 no-coverage. Two consecutive nightlies are identical (+1 kill),
so the picture is stable.

**85 % of all undetected mutants sit in `src/stream-orchestrator.ts` (710)**,
concentrated in the classification/HINT region that v2-r3 rewrote
(line numbers for main @ 6f4ac08 — re-locate against the fresh report):

- classifyOpts context build (L401 region, 17 survived): lastCategory,
  lastModel, isCompaction, lastModelLimited wiring
- HINT alias matching, `namesMatch` over `allDiscoveredRefs()` (L476, 26
  survived) and the documented B3 follow-up clusters L465/L549
  (dynamic-HINT match)
- hint-not-found fallback cascade, including explicit-hint `clearLimit` and
  registry/provider lookups (L520–570, ~120 no-coverage)
- escalation gate after normal classification (L576+, ~32 undetected)
- plus B3 follow-up: breaker-dead-end wait guard (L1107)

The v2-r3 pin tests cover the classifier itself, but **no test drives the
orchestrator wiring mutation-lethally** — the most consequential selection
code in the router has the weakest mutation coverage. Round shape: red-first
tests around the orchestrator integration surface (classifyOpts context,
HINT resolution, hint-not-found cascade), mutant-by-mutant verification via
`scripts/mutation-recheck.ts`, verdicts ledgered in `docs/mutation-triage.md`.

**Why after the spike merge:** the laya-spike branch (prev logging,
output-budget guard) shifts stream-orchestrator line numbers, so today's
mutant references go stale. Re-run the nightly on merged main first, triage
against the fresh report, use the regions above as orientation.

**Owner decision 2026-10-15 (exit-cost rule):** laya-spike does NOT merge to
main while the Laya verdict is open — if Laya fails, it gets removed entirely
rather than un-merged later. So this round triggers in EITHER ending:
(a) Laya succeeds -> spike merge, or (b) Laya is dropped -> the non-Laya
orchestrator changes (output-budget guard, prev logging) are cherry-picked
to main first. In both cases: fresh nightly on the updated main, then triage.

metrics.ts / routing.ts remainders: CLOSED 2026-11-08 (nightly N11 — see
`docs/mutation-triage.md`).

---

## Nightly N12 (2026-11-22) — metrics.ts remainders

Report: scheduled run 45017121699 (main @ 03274c1). `src/metrics.ts` is unchanged up to `7ce2502`, so the report still matches the code. Dataset: `docs/mutation-data/nightly-n12.json` (38 undetected mutants, backfilled with `scripts/mutation-carryover.ts --backfill`).

| Step | Result |
|---|---|
| Full-suite recheck (`scripts/mutation-recheck.ts`) | 17 killed by the existing suite (perTest false survivors, SUITE-KILLED); 21 survive |
| New pins: `test/metrics-lookup-fallback.test.ts` (18 tests: 17 pins + 1 contrast case added after the PR #209 review) | 18 of the 21 killed (REAL-KILLED) |
| Equivalent | 3 (EQUIVALENT, reasons in the dataset) |

Equivalent mutants:
- **L379** `cache?.model_score_cache` → `cache.model_score_cache`: `cache` is never null. Module state starts as `{}`, and `setCache` dereferences its argument at once. The `?.` guards a null that no caller produces.
- **L1109** condition → `isFreeByDefinition(ref)` alone: a `{0,0}` from the fallback chain comes from a zero `discovered` entry, an exact `free_models` match, or a config provider cost 0. The original and the mutant return the same value in each case, or the L1112 config check returns it.
- **L1120** `?? []` → `?? ["Stryker was here"]`: the literal matches only a slashless ref equal to that text, which is no model ref.

Corrections to the working notes of this round: the L1107 OR-operand mutant `fallback.output !== 0` → `false` is **not** equivalent (an OR price `{input 0, output 5}` turns into `unknown`). Test: `an OR price with a non-zero output is a price, not a placeholder`. The L1109 `discovered !== 0` mutant is equivalent only under the reasoning above, not by a general rule.

Gates on the result: `tsc` exit 0, lint gate 0 findings, prettier clean, `npx vitest run` 3774 passed / 3 skipped (300 files), AGENTS §4 count updated.

Next nightly: the carry-over gives 35 rows `recheck` (the existing suite kills them, so a re-appearance means perTest attribution again) and 3 rows `ledgered`.

---

## Nightly N12 (2026-11-22) — routing.ts remainders

Report: fresh Stryker run on main @ `7ce2502` (all of `src/routing.ts`: 1125 mutants, 1067 killed, 53 survived, 5 timeouts, score 95.29 %). Carry-over against r1/r2/r4/n11/n12: 39 `ledgered`, 14 `recheck`, 0 `triage` after this round. Dataset: `docs/mutation-data/nightly-routing-n12.json` (20 rows, the rows the earlier ledgers did not cover).

| Step | Result |
|---|---|
| Full-suite recheck (`scripts/mutation-recheck.ts`) | 12 killed by the existing suite (SUITE-KILLED); 8 survive |
| New pins: `test/routing-n12-pins.test.ts` (4 tests) | 2 of the 8 killed (REAL-KILLED: 388, 1123); 6 remain |
| Equivalent | 6 (EQUIVALENT, reasons in the dataset) |

The 14 `recheck` rows of the carry-over are the already-killed mutants (12 suite kills, 2 pin kills). A re-appearance in a nightly means perTest attribution is false again, not an open survivor. Each kill was confirmed with `--tests test/routing-n12-pins.test.ts`: red on the mutant, green on the clean source.

What the pins pin:
- **388** `noteTurnStart`: a non-number turn start is ignored (the `typeof` guard). Without the guard, `'9000' > 5000` writes a string into the boundary.
- **1123** `explainBestRanking` via `getTopModels`: a candidate without a capability profile in a `score_by` group reads `no profile, by GDPval`.
- **482** (equivalent, see below) is still covered by a fail-open test for `allDiscoveredRefs` with a registry lacking `runtime`. It documents the contract; no mutant of the list is killed by it.

Equivalent mutants:
- **392** `noteTurnStart` `>` → `>=`: an equal start writes the same number again.
- **414, 415** `getTurnDriverRef` / **431, 432** `getCurModel`: the clause `turnStartMs > 0` decides only for start values ≤ 0. There the mutant would also need `turnDriverAt < turnStartMs` (resp. `curModelAt < turnStartMs`), which requires a negative timestamp. Those are 0 or `Date.now()`, so the condition is never true. This relies on the invariant that turn timestamps are non-negative.
- **482** `runtime?.hasConfiguredAuth` → `runtime.hasConfiguredAuth` in the provider loop: the loop runs only when `canAnswerAuth` is true, and that implies `runtime` is defined.

Gates on the result: `vitest` 3779 passed / 3 skipped (301 files, incl. the PR #209 contrast case), AGENTS §4 count updated to 3779; tsc exit 0, lint gate 0 findings, prettier clean.

Open: `scripts/mutation-carryover.ts` still crashes on non-ledger input (`slice2-driveStream.json` is a raw array). That is the orchestrator ledger conversion, not part of this round.

---

## Nightly N12 (2026-11-24) — stream-orchestrator.ts carry-over gap

Report: nightly run 45406167652 (main @ `7ce2502`). `src/stream-orchestrator.ts` had 299 undetected mutants (255 survived, 44 NoCoverage). The carry-over sent **293** of them to triage, although the 2026-11-04..08 rounds had given every one a verdict. Plan: `docs/plans/2026-11-24-orchestrator-mutation-ledger.md`. Dataset: `docs/mutation-data/nightly-orch-n12.json`.

Why the carry-over missed them:
- The slice 2/3 verdicts never became a ledger. `slice2-driveStream.json` is a `mutation-recheck.ts` result array, and passing it crashed the carry-over, which now refuses such input by name. The per-mutant verdicts live in `slice2-triage/*.md`, keyed by report line and description.
- Code drift. Of the 293, 211 sit in `walkCandidates` (the old `driveStream`) and 43 in `openGroupStream` (old slice 1, where R4 still matches only 6). A probe confirmed that `mutation-instrument-one.ts` on `c101b27` reproduces all 642 slice-2 ids. Even fully converted, the old verdicts would match at most 118 of the 211; the other 175 of the 293 match nothing.

| Step | Result |
|---|---|
| Full-suite recheck on `98e6259` | 65 killed (SUITE-KILLED, killer named), 224 survive, 3 time out, 1 unconfirmed |
| Ruled with a verified reason | 18 EQUIVALENT |
| Not ruled yet | 210 OPEN (new ledger category; the carry-over keeps it in triage) |

The 18 equivalents:
- 1974, 1975, 1983: abort plumbing. An abort fires at most once, and abort() on an aborted signal is a no-op.
- 2333: an unknown fallback group resolves to null without side effects.
- 3044, 3045: implied by the neighbouring conjuncts.
- 2585, 2592, 2593, 2595, 2616, 2694, 2695, 2698, 2855, 3319, 3320, 3322: log text that names no decision, ruled equivalent per owner decision 2 of the 2026-11-04 plan. In each case the user-visible text comes from `pushStreamError` or `pushError`.

Correction to the working notes of this round: a first draft called the `length > 0` → `length >= 0` mutants (2151, 3019, 3059, 3171, 3304) equivalent. That is wrong, because `>= 0` is always true. They are OPEN.

The 210 OPEN rows continue in `docs/plans/2026-11-24-orchestrator-pin-round.md`.

routing.ts in the same report: one survivor that the earlier ledgers did not cover, nightly id 1197, L490 `provider === VIRTUAL_PROVIDER` → `true`. The fresh run of 2026-11-22 counted it killed (id 374), but by an unrelated timing test. The full-suite recheck lets it survive. A pin in `test/no-coverage-sweep.test.ts` closes the gap ("a real model whose id is `dynamic` …"). Kill evidence: `mutation-recheck.ts --tests` shows it red on the mutant and green on the clean tree. Ledger row added to `nightly-routing-n12.json` (REAL-KILLED). After this round the carry-over gives routing.ts 0 triage.

---

## Recheck of the 88 carry-over rows (2026-12-12) — the release-rehearsal kills are not kills

Input: the 88 rows the 2026-11-24..12-11 carry-over marked SUITE-KILLED / recheck (65 orchestrator, 9 metrics, 14 routing; nightly 2026-12-11, main @ `5b9f4d0`). Recheck on a clean `f0f04f6` tree with the full suite: 88 of 88 `killed`.

That result was wrong for 72 of the 88. The full-suite killer of these 72 is `test/release-rehearsal.test.ts`, and that test does not check behaviour. It runs `npm pack`, whose `prepack` builds and type-checks the tree. A mutant that breaks the type narrowing (for example `src/metrics.ts:463` `if (true)`) fails `tsc` with TS2322, and the packing test goes red. That counts as killed, but no behavioural assertion catches the mutant.

Re-run of the same 72 mutants with `release-rehearsal.test.ts` excluded (`/tmp/recheck72-results.json`, 307 remaining files):

| Result | Count |
|---|---|
| killed by a behavioural test | 3 (`laya-chain` 1, `expensive-model-read-block` 2, both in the recheck JSON) |
| survived (no test kills them) | 68 |
| unconfirmed | 1 |

The 68 survivors by file: `stream-orchestrator.ts` 56, `routing.ts` 6, `metrics.ts` 6. These are **undetected**, not SUITE-KILLED. Their carry-over verdicts in `nightly-n12.json`, `nightly-orch-n12.json` and `nightly-routing-n12.json` (category SUITE-KILLED, killer `release-rehearsal`) are false and are not patched in this round. They stay open until each one gets a behavioural pin or an EQUIVALENT verdict with a reason.

The other 16 of the 88 are killed by a behavioural test (`release-rehearsal` is not their killer), so those verdicts hold.

Tooling defect, fixed on branch `test/mutation-recheck-2026-12-12` (commit `114ebd2`, then the copy-policy follow-up): `scripts/mutation-recheck.ts` counted any failing test file as a kill, so a build failure of a type-breaking mutant became a kill. Now each mutant is type-checked first. A mutant that does not type-check runs without the build-running tests (`BUILD_RUNNING_TESTS`), and a mutant that type-checks keeps every test, so a real packaging regression still counts. The tool's own test file never runs in a mutant copy (`TOOL_SELF_TESTS`).

The 4 NEW literals of the empty-candidate narration (`src/stream-orchestrator.ts:1169, 1171, 1172, 1174`) are pinned in `test/walk-empty-candidates.test.ts`. The mutants are killed by that file (killer named, `scripts/mutation-recheck.ts --tests`). The helper `test/helpers/walk-stub-ctx.ts` gained an optional `drive` argument, which is backward compatible. The four ledger rows are not yet changed from NEW; that happens in the ledger round, after the owner has decided on the 68 survivors above.

---

## Outcome of the 68 survivors (2026-12-12, branch test/mutation-recheck-2026-12-12)

The 68 are the survivors of the recheck above, after the build-kill fix (`fix: mutation recheck no longer counts build failures as kills`). Verdicts with the reason, per file:

Ids are written `#id`, source lines `L<line>`.

**src/metrics.ts (6) — 5 EQUIVALENT, 1 KILLED:**
- #520 `!modelRegistry` → `false` in `registryCost` (L1020): EQUIVALENT. The guard is redundant, because `registryPriceStrict` returns null without a registry.
- #522 `catch` body → `{}` in `registryCost` (L1023): EQUIVALENT. The function returns `undefined` instead of `null`, and its only caller (`resolveCostPerM`) tests `if (regCost)` for truthiness.
- #526 `!modelRegistry` → `false` in `registryPriceStrict` (L1037): EQUIVALENT. `findRegistryModel` returns `undefined` without a registry, so the result is still `null`.
- #589 `[]` → `["Stryker was here"]` in the discovered-model lookup (L1108): EQUIVALENT. A string element never matches a real ref.
- #469 `catch` body → `{}` in the free-definition gate (L905): EQUIVALENT. The `registryPrice` binding stays `undefined`, so `undefined === null` is false, the same as the `return false` it replaces.
- #239 `typeof registryCw === 'number'` → `true` in `lookupContextWindow` (L463): **KILLED** by `test/routing-recheck-pins.test.ts` (a registry that answers with a non-number window must fall through to the scan cache). First ruled EQUIVALENT because the field is typed `number`; the review of PR #237 pointed out that the same kind of typed-input guard was pinned in N12 (id 388), and the mutant is observable with a wrong-typed value.

**src/routing.ts (6):**
- #1047 `v !== null` → `true` in the `min_gdpval_pct` gate (L347): **KILLED** by `test/routing-recheck-pins.test.ts` (an unscored ref in a pool whose maximum is 0 has threshold 0 and must be dropped).
- #1232, #1234 (L539, `getTurnDriverRef`) and #1249, #1251 (L560, `getCurModel`): **KILLED** by the same file. The `typeof turnStartMs === 'number'` clauses and their compound with `turnStartMs > 0` ignore a non-number turn start, with the input of the N12 pin for #388. First ruled EQUIVALENT, then pinned after review. A first note that read #1234/#1251 as the `turnStartMs > 0` clause was wrong: they are the `typeof` clause.
- #1250 `&&` → `||` on the turn check (L560): **KILLED** by the same file (current-turn `getCurModel`). The earlier full-suite kill of this mutant is not trusted: it does not type-check (TS18048 on `turnStartMs > 0`), so it may have been a release-rehearsal build kill.
- #1304 `runtime?.hasConfiguredAuth?.(provId)` → `runtime?.hasConfiguredAuth(provId)` (L664): EQUIVALENT. The loop is only reached when `canAnswerAuth` is true, which means `hasConfiguredAuth` is a function.

**src/stream-orchestrator.ts (56) — OPEN, not pinned in this round.** They sit in the probe and failover paths (`probeAttempt`, `collapseAttempt`, `st.until`, `result.reason`, `observeFailure`) and the warn/fallback branches of `walkCandidates` and `pinnedTurn`. Each needs a stream-level test with a driven orchestrator, not a unit call. They got their own PR (owner decision 2026-12-12); the outcome is in the next section. The 210 OPEN rows stay with `docs/plans/2026-11-24-orchestrator-pin-round.md`. `extractContextWindowFromError` is private, and `test/overflow-try-larger.test.ts` tests its own copy, which cannot kill a mutant in `src/`.

Corrections made during this round and its review:
- The routing L539/L560 survivors were first read as "whole condition → `true`". They are sub-expressions of the guard.
- A first pin for #1234 claimed a kill and did not kill. It was removed, not kept as a false pin.
- Review of PR #237: #1232/#1234/#1249/#1251 and #239 were first ruled EQUIVALENT by type; with a wrong-typed input they are observable and are now pinned.
- The build-runner scan is a heuristic. It covers `test/**/*.test.ts` with string and argv-array spawn forms, a `tsc` call and a rehearsal import. A build reached only through a helper module outside `*.test.ts` is not seen.

## Outcome of the 56 orchestrator survivors (2026-12-12, branch test/orchestrator-survivors-2026-12-12)

Plan: `docs/plans/2026-12-12-orchestrator-false-kills.md`. The 56 `src/stream-orchestrator.ts` rows were ledgered SUITE-KILLED only by `test/release-rehearsal.test.ts` (a build kill). Each was pinned with `scripts/mutation-recheck.ts --tests <file>` (type check per mutant, then the pin file): **47 KILLED, 9 EQUIVALENT, 0 OPEN.** The ids are those of the 2026-12-11 nightly (run 48859186459).

**KILLED (47):**
- Batch A, `extractContextWindowFromError` (#1990, #1997, #2001) by `test/orchestrator-overflow-parse.test.ts`, which drives the private parser through the overflow path of `driveStream` (nothing is exported for a test).
- Batch B (#2035 `recordServedRef` group guard, #2107 and #2120 `planToolFollowUp`, #2210 classifier notify) and batch D (#2554 continue narration, #2609 and #2611 `classifyBehindPin`) by `test/orchestrator-walk-pins.test.ts` and `test/tool-follow-up-group.test.ts` (its harness moved to `test/helpers/dynamic-group-world.ts`).
- Batch C, hint decision records (#2283, #2305, #2306, #2310, #2312, #2316, #2318) by `test/hint-correction-prev-turn.test.ts`: a group HINT's correction record names the served ref, a model HINT writes exactly one `mhint` outcome record and no correction.
- Batch E, thrown-open wording and warn gate, free-day-cap hook (#2704, #2706, #2709, #2775) and the finite-check on `result.resetAtMs` (#2784, #2786, L1414) by `test/orchestrator-walk-pins.test.ts`. The finite-check was first ruled EQUIVALENT (NaN and ±Infinity fail the wait condition anyway); the PR #238 review pointed out that a string reset time coerces in the subtraction and starts a wait-and-retry, the same wrong-typed-input precedent as #239/#388.
- Batches F and G, the forced breaker probe (#3092, #3103, #3129-#3131, #3137, #3142, #3145-#3147, #3151, #3169, #3170) and the cooldown collapse retry (#3193, #3225, #3226, #3238, #3242, #3243, #3247, #3250, #3293, #3312, #3313) by `test/orchestrator-probe-collapse-pins.test.ts`.

**EQUIVALENT (9):**
- #1965 `outer?.reason` in `openCandidateAttempt` (L60): the listener that reads it is registered only when `outer` exists; the mutant fails TS18048.
- #2274 `'hintType' in classification` → `true` (L744): the inner branches test `hintType` themselves.
- #2279 `if (log)` → `true` (L746): with the decision log off the writers throw on a null config and swallow it (fail-open), so no record is written either way. The log-off test pins that nothing is written.
- #2489 `sessionCtx?.modelRegistry` inside the arrow of the hint fallback pool (L922): sessionCtx is defined under the enclosing `if`.
- #3034, #3036 `allFailed && groupName` (L1672): every loop iteration that does not return pushes an error, so `allFailed` is true at that point (the empty list returns earlier), and `getFallbackGroup(undefined)` is null. The PR #238 review found the one path that broke this: a silent skip without a recorded reason pushed nothing, so a walk of only such skips ended with no terminal event (a hang like pre-release finding t2) and skipped the fallback cascade. Fixed in the same PR (`pushError` with the default reason "skipped by tryStream (no reason recorded)", red-first in `test/thrown-stream-blocklist-seams.test.ts`); the ruling holds for the fixed code, checked by listing every `continue` of the loop.
- #3084, #3086 `st.open && st.until !== undefined` in the breaker pick (L1731): `undefined < soonestUntil` is false.
- #3351 `!prev` → `false` in `extractPreviousUserMessage` (L2010): `prev.content` throws inside the try, whose catch returns `undefined`.

#1965 was ruled by reading the code only; the other equivalents were also run through the recheck and survived with the pins in place.

The 56 ledger rows in `docs/mutation-data/nightly-orch-n12.json` carry these verdicts. The row at L1708 (`st.open || st.until !== undefined`, ledger id 3072) is #3085 of the 2026-12-11 nightly. It was not among the rechecked rows; rechecked now with the probe pins it survives, the same redundant guard as #3084/#3086, ruled EQUIVALENT with them.

The same rechecks killed three rows of the 210 OPEN set (`docs/plans/2026-11-24-orchestrator-pin-round.md`): #2002 (`!cw && !req`, L103) by `test/orchestrator-overflow-parse.test.ts`, #2774 (`?? 0` → `&& 0`, L1388) and #2777 (the free-day-cap log line, L1390, pinned with its full wording) by `test/orchestrator-walk-pins.test.ts`. Their ledger rows are REAL-KILLED; 207 remain OPEN.

Each ledger row of this round names its 2026-12-11 nightly id in the `why` column, because the ledger ids are those of the 2026-11-24 run.


## Outcome of the orchestrator pin round, batches 1–2 (2026-12-12)

Plan: `docs/plans/2026-11-24-orchestrator-pin-round.md`. 38 rows moved from OPEN in `docs/mutation-data/nightly-orch-n12.json`: 30 REAL-KILLED, 8 EQUIVALENT. Each verdict was checked by a `scripts/mutation-recheck.ts --tests` run (red on the mutant, green on the clean tree) or by a span argument written in the ledger `why` column.

- **Batch 1 (helpers, class helpers, `driveStream`; 16 rows)**: 16 REAL-KILLED. 14 by the new `test/orchestrator-pin-round-b1.test.ts` (incl. #1981, which first survived and was killed by the listener-removal test), 2 by the existing `test/tool-follow-up-group.test.ts` (#2122, #2613).
- **Batch 2 (cascade, final error; 22 rows)**: 14 REAL-KILLED (13 by `test/orchestrator-pin-round-b2.test.ts`, #3299 by `test/orchestrator-probe-collapse-pins.test.ts`); 8 EQUIVALENT (#3030, #3032, #3315, #3317: `allErrors.length` guards that are always true at the tail; #3055, #3069, #3071, #3072: a term the condition reduces to, always true or irrelevant at that point).

Notes:

- The ledger lines of the cascade and tail rows sit 23 lines behind the nightly report (the source grew since 11-24). Rows were matched by mutator, replacement and original text, with the `context` column as tie-break.
- The EQUIVALENT rulings rely on the silent-skip fix on `main` (`ba3dace`): every walk-loop `continue` now pushes an error, so the tail never runs with an empty `allErrors`.
- **Batch 3 (`openGroupStream`; 27 rows = 11 + 12 + 4)**: 11 rows were killed by the existing suite at the BASE recheck (`hint-correction-prev-turn`, `tool-follow-up-group`) and are recorded as killed. 12 rows are killed by the batch-3 run of `test/orchestrator-pin-round-b3.test.ts` together with `test/hint-correction-prev-turn.test.ts`, which the run does not separate; the hint file gained one new case (a group HINT naming the served group writes no correction) and one added assertion (the exact previous-turn id). 4 are EQUIVALENT (#2309 `tier` hints are never built; #2391 `hintTargetMatches` already matches `ref === target`; #2440/#2442 the sibling check's `includes('/')` guard only matters for a bare name, which never equals a ref).
- **Existing-suite kills**: a recheck of all 201 candidate ids against the pre-round suite (the ten existing orchestrator and hint test files) killed 40 of the still-OPEN rows. They are recorded as killed with the file that kills them, so the remaining regions have fewer rows left than the plan lists (113 OPEN after batch 3).

## Outcome of the orchestrator pin round, batches 4–6 + residuals (2026-12-13)

Plan: `docs/plans/2026-11-24-orchestrator-pin-round.md`. Of the 113 OPEN rows that remained after batch 3, **67 are decided** in `docs/mutation-data/nightly-orch-n12.json` (64 REAL-KILLED, 3 EQUIVALENT) and **46 stay OPEN** for a follow-up round. The ledger now totals 196 REAL-KILLED, 43 EQUIVALENT, 8 SUITE-KILLED, 46 OPEN of 293.

**Correction (found in the PR #241 review, same day).** The first version of this entry claimed all 113 rows decided. It was wrong: the ledger's `id` column is NOT the 2026-12-11 nightly report's mutant id (the ledger comes from an earlier numbering; only 79 of 293 ids coincide). The batch slices and the recheck runs used the 113 ledger ids as report ids, so they pinned and rechecked 113 *different* mutants (25 coincided), and the ledger update copied their verdicts onto the wrong rows. The earlier rounds were not affected: they recorded the nightly id in each row's `why` (151 of 154 checked rows agree with the alignment below). Repair:

- The 293 ledger rows were aligned to the 293 undetected report mutants by (mutator, replacement, original text) in source order (one-to-one, no leftovers on the ledger side).
- The 113 rows of this round were rechecked against the full suite under their *correct* report ids (the unmutated tree is the nightly revision, which differs from `main` by the three silent-skip-fix lines; the one test that needs the fix is skipped there, and no mutant targets those lines). 56 were killed, 57 survived.
- Sourcery's review of the PR flagged the same symptom row by row (e.g. #3084–#3086 marked EQUIVALENT although their message/arithmetic mutants are detected, #2801 marked killed although `null` versus `undefined` is unobservable).
- New pins for what the review found: forced-probe name and delay boundary, the failing forced-probe open, the two remaining soft-failure labels (`no response within timeout`, `empty response from model`). They kill 8 of the survivors.
- Three survivors are EQUIVALENT: ledger #2951 (the paid branch's provider-error label has a no-detail arm that is unreachable: a provider_error reaches the paid branch only when `result.detail` matched 429/402 or rate-limit wording), ledger #2784 (`waitMaxMs > 0` to `>= 0`: with `waitMaxMs === 0` the later conjunct `resetInMs > 0 && resetInMs <= waitMaxMs` is unsatisfiable) and #2801 (the retry open's `.catch(() => null)` to `undefined`: `retryTarget` is only read for truthiness).
- The 46 rows left OPEN each carry their report id in `why` (`2026-12-11 nightly id #N`), so the follow-up round starts from the right mutants. They sit in the walk start and wait-for-reset block (L1234–1408), the retry/cascade labels (L1449–1613) and the probe/collapse tail (L1772–1943).

Notes:

- Rows killed: the killer file is the confirmed full-suite killer of the recheck run (`/tmp` artifacts are not kept; re-run with `scripts/mutation-recheck.ts` and the report ids in `why`).
- The nightly-revision tree is not `main` HEAD; kills transfer because no mutant of this round targets the three differing lines.
- Suite after the round: see the ratchet line in `AGENTS.md`. New test files: `test/orchestrator-pin-round-b4a.test.ts`, `-b4b`, `-b5`, `-b6`, `-b4c`.

### Follow-up round: the 46 rows left OPEN by the correction

Plan: `docs/plans/2026-11-24-orchestrator-pin-round.md`. The 46 rows were rechecked and pinned under their correct 2026-12-11 report ids (the id is in each row's `why`). **42 REAL-KILLED, 4 EQUIVALENT, 0 OPEN.** The ledger now totals 238 REAL-KILLED, 47 EQUIVALENT, 8 SUITE-KILLED, 0 OPEN of 293.

- Pins: the walk main loop in `test/orchestrator-pin-round-b4a.test.ts` (breaker-skip note, thrown-open breaker feed, abandoned null open, the empty 429 body log line, the aggregate name of a rate-limited candidate, the empty "trying" suffix of the last candidate on six branches, the wait-for-reset boundary / seconds / routerLog line / stream time, the try-larger overflow record and recursive label, repetition-loop and truncation records and wording) and the probe and collapse tail in `test/orchestrator-pin-round-b6.test.ts` (probe failure bookkeeping, collapse wait budget and its two routerLog lines, the compaction error text with and without detail, the repetition-loop record, a throwing retry, local slot release, stream time).
- EQUIVALENT: #2763 (`?? ''` fed to `isFreeTierDailyCapText`, which looks for one substring that neither value contains), #2796 (`waitMaxMs > 0` → `true`: at 0 the later conjuncts cannot hold), #3183 and #3184 (the `candidates.length > 0` conjunct of the collapse guard is redundant with `allFailed`).
- Red-first evidence: all 46 ids were run against the nightly-revision tree with `scripts/mutation-recheck.ts --tests` over the two pin files; 41 were killed on the first run, #2921 (the no-detail "loop detected" wording) survived and got its own test, the other 4 are the EQUIVALENT rows above.
- The redundancy gate stopped a new test file (a third copy of the logger-mock block), so the walk pins went into the existing b4a file.


## Outcome of the residual round (2026-12-13): ledger-less orchestrator rows and the release-rehearsal rows

Scope: the 54 re-checks of this round. 12 orchestrator mutants were checked against the report source of the 2026-12-11 nightly (11 had no row in `nightly-orch-n12.json` and were added; #2442 had a row under a different key and was updated). 42 metrics/routing mutants were checked against HEAD: the 34 undetected mutants and the 8 `Killed` build-kill rows of `metrics.ts` (ids 458, 583, 585, 596, 605, 610, 613, 621). The build-kill rows are re-checked as survivors, because a build kill no longer counts.

- Orchestrator, 12 mutants: 5 killed by the existing `test/walk-empty-candidates.test.ts` (#2625, #2626, #2627, #2630, #2633); 1 REAL-KILLED by the new pin in the same file, the visible-text describe (#2632, the uppercase `[router] Routing failed:` literal); 6 EQUIVALENT (#2319, #2368, #2373, #2420, #2442, #2475).
- Metrics, 28 mutants: 10 killed by existing suites (#221 `test/laya-chain.test.ts`, #239 `test/routing-recheck-pins.test.ts`, and the 8 build-kill rows, all by `test/metrics-lookup-fallback.test.ts`); 1 REAL-KILLED by the new pin in `test/slug-resolution.test.ts` (#0, `mapLookup` before `loadModelMap` with an empty wildcard list); 17 EQUIVALENT.
- Routing, 14 mutants: 7 killed by the existing `test/routing-recheck-pins.test.ts` (#1047, #1232, #1233, #1234, #1249, #1250, #1251); 7 EQUIVALENT (#1016, #1304, #1696, #1787, #1806, #1896, #1937).

Equivalence arguments, one per class:
- Sentinel arrays (`["Stryker was here"]` in place of `[]`): the consumers `find`, `filter`, `includes` and `for…of` compare the element's `provider`, `id`, `ref`, `ts` or the array element itself. A string element has none of these fields, so each consumer yields the same empty result. Where the element reaches a registry lookup, the registry finds no model under that id.
- `if (!slug) return null` → `false` (#300, #313): unresolved slugs are `null`, `undefined` or `''`, and no profile or provenance entry is keyed by one of them.
- Empty catch blocks (#469, #522): the caller treats `undefined` and `null` alike, or the function's own `=== null` test yields the original `false`.
- Registry guards duplicated in a caller (#520, #526): the same guard runs first in the callee, or the callee is reached only after its own guard.
- `'gdpval'` → `''` on the default score column (#1696, #1787, #1806, #1896, #1937): both values are non-capability columns, so `calculateScore` and `rankByScore` compute the same scores.
- `v !== null` → `true` (#1016): the mutant covers exactly the null check; the gate runs only for `min_gdpval > 0`, and `null >= min` is false for every such `min`.
- Orchestrator: `'hintType' in classification` → `true` (#2319) and `hintType === 'model'` → `true` (#2368) act only on a `hintType` that is neither `'group'` nor `'model'`. The producers set only those two (content-classifier.ts L566, L589, L645, L675, L1065); the `'tier'` member of the type has no producer. `hintSiblings` (#2373) is assigned on every path before it is read. `!cfg.exclude` → `false` (#2475): `isExcluded` returns `false` for `rules: undefined`.

Two candidate pins were checked red-first and dropped. The `HINT model` absence assertion for #2368 killed nothing, because the mutant is unreachable for the producers' values. The strict `min_gdpval` pin for #1016 killed nothing, because the mutant is equivalent.

Ledger status: `nightly-orch-n12.json`, `nightly-n12.json` and `nightly-routing-n12.json` carry a verdict for every mutant re-checked here. Older ledgers (`nightly-n11.json`, `nightly-r1.json`, `nightly-r2.json`, `nightly-r4.json`) stay unchanged as history. Checked by mutator, replacement and original text across all ledgers, every undetected mutant of the 2026-12-11 nightly (orchestrator 305, metrics 73, routing 54) has at least one row. Line numbers in the older ledgers come from earlier revisions, so they are not used for matching.

Still open, not covered by this round: the SUITE-KILLED rows whose killer was not re-verified (open item from 2026-12-12), and the 15 R4 EQUIVALENT rows, which have not been re-checked by a full-suite recheck (2026-11-04 memory).
