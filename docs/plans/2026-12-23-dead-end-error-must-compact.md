# A dead-end walk that compaction would fix must make Pi compact

**Status:** approved 2026-12-23 (owner approved the fix in chat) — in progress

## Problem

When every candidate of a walk fails, the router ends the turn with
`errorMessage: "[router] All N candidate(s) failed."`. Pi decides on
auto-compaction from `errorMessage` alone (`isContextOverflow` in pi-ai) and
returns false for that text. A session whose transcript has outgrown its
largest reachable models therefore dead-ends on every turn.

Observed 2026-12-23: an estimated 378k input tokens, 400k-window candidates
skipped by the pre-flight window guard, the other providers answering 429. Ten
turns in a row failed; the session recovered only after a compaction.

Three defects produce this:

1. The "compaction" short-circuit needs **every** failure of the walk to be a
   window skip. One cooldown or 429 next to the skips disables it.
2. The fallback cascade recurses with fresh counters, so a window skip in an
   earlier group is forgotten and only the last group decides.
3. The aggregate text appends "Pi should compact and retry" to the message
   **content** only; `errorMessage` never carries it, so Pi does not act.

## Solution

At the dead end, `errorMessage` starts with `prompt is too long: …` when
compaction can unlock something:

- some candidate anywhere in the walk, cascade included, was skipped **only**
  for its context window and that window is at least
  `MIN_COMPACTION_TARGET_WINDOW` (32,768 tokens: room for Pi's kept recent
  messages, the system prompt, tools and a minimal answer), or
- a provider failure text of the final group matches the overflow patterns.

The "Pi should compact and retry" line appears exactly when `errorMessage`
carries that prefix. The router's own skip lines no longer count as overflow
text (they contain "context window" and so matched by accident). The
all-candidates-skipped short-circuit is unchanged.

The walk evidence is kept per proxy stream, which every recursion shares.

Steps:

- [ ] Red tests in `test/dead-end-compaction.test.ts`: mixed skip + failure,
      skip in an earlier cascade group, hint line versus `errorMessage`.
- [ ] Implement in `src/stream-orchestrator.ts`, constant in
      `src/context-budget.ts`.
- [ ] Gates, review, PR.

## Decisions taken

- A large candidate that was tried and failed does not veto compaction. The
  turn is dead at that point; compaction opens the skipped candidate. The cost
  is that a transient outage of a larger model can compact a session earlier
  than strictly needed.
- A skipped window below the floor does not ask for compaction: the context
  would not fit after compacting either.

## Open decisions

None for this fix.

## Verified against

`fa37003`, installed pi 1.11.0 (`agent-session.js` `_checkCompaction`, pi-ai
`utils/overflow.js`). Not verified: whether the summarization request Pi sends
through the router fits the remaining candidates in every dead end. If it does
not, compaction fails and the turn ends as it does today.
