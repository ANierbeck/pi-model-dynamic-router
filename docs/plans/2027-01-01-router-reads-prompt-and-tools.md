# The router does not see Pi's system prompt and tools

**Status:** in progress (2027-01-01) — implementation, gates and internal review complete; push/PR pending owner approval

## Problem

Pi hands a registered provider a `TranscriptContext`: `normalizeContext()` puts
the system prompt and the tools into system messages, and the context has only
`messages`. The router still reads `context.systemPrompt` and `context.tools`.
Three things follow:

1. **Window estimate:** `estimateInputTokens` counts message `content` only.
   Pi keeps its prompt in `sections` and its tools in `toolsAdded`, so about
   13 000 to 19 000 tokens per request are missing
   ([research](../research/2027-01-01-window-estimate.md)). The pre-flight
   window skip and `maxTokens` capping plan with too much room.
2. **Free-tier filter:** `withoutFreeTier` returns early because
   `context.tools` is empty, so a tool follow-up can move to a free or
   meta-router model.
3. **Printed tool-call detection:** `hasTools` is false, so markup printed as
   text is not treated as a failure.

Items 2 and 3 are read from the code, not observed in a live run.

## Solution

Read prompt and tools from the transcript, with pi-ai's replay helpers.

- `src/context-budget.ts`: `estimateInputTokens(context)` counts every system
  message's `content` and `sections` plus `getCurrentTools(context.messages)`.
  The `tools` parameter and the `systemPrompt` field go away. Counting each
  system message as sent is slightly high for providers that merge them; that
  is the safe direction.
- `src/stream-orchestrator.ts`: `withoutFreeTier` and `hasTools` use
  `getCurrentTools`.
- `fitsAfterCompaction`: keep the system messages and drop the conversation.
  Today it drops both, so the fixed part counts as zero.
- `isCompactionTurn`: compare conversation messages only. A constant 15 000
  tokens on both sides would hide real drops from its 30 % threshold.
- Tests build contexts with `normalizeContext()`. Contexts with `tools` or
  `systemPrompt` fields, which Pi never sends, are why the suite stayed green.

### Effects

- More candidates with small windows are skipped, and `maxTokens` is capped
  lower. That is the intended correction.
- Tool follow-ups stop using free and meta-router models again (fail-open when
  nothing else is left).
- Answers that print tool-call markup fail over again.

### Out of scope

- A better tokenizer than characters/4.
- The about 20 tokens of the served-model line (PR #276), added after the
  estimate.

## Open decisions

1. Resolved 2027-01-01 (owner): one plan and one PR for all three symptoms — they
   share one cause (the router reads context fields Pi no longer fills).

## Verified against

`adfb8bd` (main after PR #276), pi and pi-ai 1.12.0, the session files of this repository.

## Implementation steps

Each test is seen red before its change.

1. [x] `test/window-estimate-transcript.test.ts`: a `normalizeContext()` context
   with sections and tools is estimated at least at their size; then change
   `src/context-budget.ts` and its callers.
2. [x] `test/dead-end-compaction.test.ts`: a walk skips a model whose window fits the conversation but
   not conversation plus prompt plus tools.
3. [x] Compaction: the dead-end floor includes the system message, and a
   conversation-token drop is still detected with a large system prompt.
4. [x] Tool guards: a tool follow-up with a transcript context drops the free
   candidate, and printed markup fails over; then `withoutFreeTier` and
   `hasTools`.
5. [x] Move tests that use the old context shape to `normalizeContext()`.
6. [x] Gates (`tsc`, lint, format, suite, coverage with unchanged thresholds,
   build), CHANGELOG, suite ratchet, internal review.
7. [ ] Push and open one PR after owner approval; merge requires separate owner
   approval.
