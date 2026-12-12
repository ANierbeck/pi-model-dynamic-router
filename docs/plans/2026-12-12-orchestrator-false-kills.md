# Orchestrator survivors hidden behind build kills: the 56 rows ledgered SUITE-KILLED by `release-rehearsal`

**Status:** done, 2026-12-12. The verdicts and the recheck evidence are in `docs/mutation-triage.md`, "Outcome of the 56 orchestrator survivors" (the repo's results ledger for mutation work), the per-row data in `docs/mutation-data/nightly-orch-n12.json`. Follows from the recheck in `docs/mutation-triage.md` ("Recheck of the 88 carry-over rows", PR #237). Related, not merged with: `2026-11-24-orchestrator-pin-round.md` (the 210 OPEN rows; a different set).

**Verified against:** `main` @ `196988d`. The 56 rows are the `src/stream-orchestrator.ts` survivors of a recheck on a clean `f0f04f6` tree with `test/release-rehearsal.test.ts` excluded (nightly 2026-12-11, run 48859186459). Ledger rows matched by file, mutator, replacement, original and context. Not verified: whether each of the 56 is a gap or equivalent (that is step 1).

## Problem

`docs/mutation-data/nightly-orch-n12.json` carried 57 rows as SUITE-KILLED with the killer `test/release-rehearsal.test.ts`. That test runs `npm pack`, whose prepack builds the tree, so a type-breaking mutant "kills" it without any behavioural assertion. Without it, 56 of the 57 survive the suite. They were invisible to the carry-over, so they have had no verdict.

## Solution

The ledger rows are corrected (done in this branch: category OPEN, killer cleared, reason recorded). The 56 are then ruled and pinned like the OPEN rows of the pin round, but they are tracked here because they were never in that plan's 210.

1. [x] Rule each of the 56 EQUIVALENT or gap. A log line that names a decision, and user-visible narration, count as behaviour. A guard that is only type-redundant is **not** equivalent: a wrong-typed input makes it observable (the rule the PR #237 review applied to #388, #1232 and #239).
2. [x] Pin the gaps red-first with a driven orchestrator, verified by `scripts/mutation-recheck.ts --tests <file>` (the tool now type-checks each mutant and runs it with the full suite).
3. [x] Move the rows from OPEN to REAL-KILLED or EQUIVALENT in `nightly-orch-n12.json`.
4. [x] Close with a `docs/mutation-triage.md` entry, the AGENTS §4 count and the gates.

## Batches

By region of `src/stream-orchestrator.ts` (line numbers of `f0f04f6`; rows are counted from the recheck):

| Batch | Region | Mutants |
|---|---|---|
| A | `extractContextWindowFromError` L93, L100, L103 (private; `test/overflow-try-larger.test.ts` tests its own copy) | 3 |
| B | header and class setup L60, L380, L495, L511, L639 | 5 |
| C | hint decision log L744-L769 | 9 |
| D | `openGroupStream` L922, L1007; pinned-turn classification L1121, L1124 | 4 |
| E | skip narration and free-day cap L1296, L1298, L1388, L1414 | 6 |
| F | breaker probe L1672-L1811 | 17 |
| G | cooldown collapse L1854-L2010 | 12 |

Batch sizes are counts of the 56 recheck rows by line range (3 + 5 + 9 + 4 + 6 + 17 + 12), not verdicts.

## Open decisions

None. Both questions raised at proposal time were settled during the work: batch A drives `extractContextWindowFromError` through the overflow path (nothing exported for a test), and batches F and G are built on `walkStubWorld` without waiting for pin-round fixtures (the pin round can reuse `test/orchestrator-probe-collapse-pins.test.ts`).
