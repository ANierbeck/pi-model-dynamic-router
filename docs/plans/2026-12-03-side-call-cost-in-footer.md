# Side-call cost is missing from the router footer

**Status:** proposed — 2026-12-03. Not started. Owner 2026-12-03: not in 2.0.1 (bugfix-only release); earliest target is a minor release (2.1.0, SemVer: visible behaviour change). Open decision 1 needs the owner before step 3.

**Verified against:** `main` @ `07c9958` (PR #227 merged). pi-coding-agent 1.8.0:
`dist/core/usage-totals.js` (`getUsageCostBreakdown`, tool-result bucket
"Tools/summaries"), `dist/core/agent-session.js:433` (tool result carries
`usage`), `dist/core/extensions/types.d.ts:1330` (`appendUsage`),
`docs/extensions.md` ("pi.appendUsage(record)"). Router side:
`src/event-handlers.ts:361-381` (footer loop: assistant messages and `usage`
entries only), `src/content-classifier.ts` (no `usage` reference),
`src/delegation.ts:204-209,336`, `src/worker-step.ts:88`,
`src/bulk-read.ts:406`.
Checked 2026-12-03: `probeAndCache` in `src/classifier-cloud-probe.ts`
makes its own cloud `completeSimple` calls, so scan probes are billable
calls too (solution bullet 4). Not checked: the live footer numbers (no
interactive session in this round).

## Problem

The router's footer replaces Pi's footer. Its cost, and the `~$/step` figure,
come from `event-handlers.ts:361-381`, which sums assistant messages and
`usage` entries. Two kinds of router-side model calls are missing from that sum:

1. **Cloud classifier calls** (`content-classifier.ts`, `completeSimple`). The
   response's `usage` is never read and no usage entry is written. Their cost
   appears in neither the footer nor Pi's `/session` totals.
2. **Sub-calls of `worker_step`, `bulk_read` and delegation.** Their usage rides
   on the tool result (`worker-step.ts:88`, `bulk-read.ts:406`,
   `delegation.ts:336`). Pi counts it in `/session` (tool-result bucket). The
   router footer does not read tool-result usage, so the footer undercounts
   what `/session` shows.

Consequence: the footer cost is the main-model cost only. The size of the gap
is not measured yet (step 1).

`/router cost` and budget pacing read `usage_log`, a separate ledger. This plan
does not change `usage_log`. The owner decision of 2026-10-04 (no changes to
`/router cost`) stands.

## Solution

- **Footer (sub-calls):** the footer loop also counts `toolResult` messages that
  carry `usage`. No new record is written; the data is already persisted by Pi.
- **Per-step figure:** `stepCost` in `formatCacheStatus` derives `~$/step`
  from the same sum the footer total uses, so the side-call usage added to
  the total also raises the per-step figure. Without this, `~$/step` stays
  understated while the total becomes complete.
- **Classifier (cloud calls):** `content-classifier.ts` reads `usage` from the
  `completeSimple` result and hands it to an injected recorder. The wiring in
  the extension passes `pi.appendUsage({ kind: 'classifier', provider, model,
  usage })`. The classifier stays free of the extension API.
- **Scan probes:** `probeAndCache` in `classifier-cloud-probe.ts` performs its
  own cloud `completeSimple` calls; it gets the same injected recorder, and
  a billable probe records `kind: 'classifier'` exactly like a classify
  call.
- `usage_log`, `/router cost` and budget pacing are unchanged (open decision 2).

## Steps (red first, AGENTS §4)

1. **Measure the gap (no code).** From the owner's session files under
   `~/.pi/agent/sessions`, sum the tool-result `usage` the footer currently
   skips, and compare it with the assistant-message total. Write the numbers to
   `docs/research/2026-12-03-side-call-cost.md`. Classifier calls leave no
   session record, so their share cannot be measured this way; say so in the
   research note.
2. **Red test, footer.** A session branch with one assistant message and one
   `toolResult` that carries `usage`: the footer totals must include the tool
   result. Fails against the current loop.
3. **Implement the footer change** (`event-handlers.ts`). Needs open decision 1.
3a. **Red test, per-step figure.** A session branch where a `toolResult`
   carries `usage`: the `~$/step` figure must rise with it. Fails while
   `stepCost` counts assistant messages only.
4. **Red test, classifier.** A cloud classify call whose `completeSimple` result
   carries `usage`: the recorder is called once with `kind: 'classifier'` and that
   usage. Fails: there is no recorder.
5. **Implement the recorder** in `content-classifier.ts` and wire it to
   `pi.appendUsage` where the extension is set up.
5a. **Red test, scan probes.** A billable `probeAndCache` call whose
   `completeSimple` result carries `usage`: the recorder is called once with
   `kind: 'classifier'`. Fails: the probe has no recorder.
6. **Gates:** `npx tsc --noEmit`, `npm run lint`, `npx vitest run`,
   `npm run test:coverage` (thresholds unchanged), `npm run build`.
7. **Docs:** CHANGELOG `Changed` entry (the footer cost now includes side calls,
   so the number rises for the same work). README if it describes the footer.

## Open decisions

1. **Owner:** accept that the footer cost rises. It becomes complete, but for
   the same work it shows more than before. Subscription providers are shown at
   list-price cost, the same basis as today's assistant messages.
   Recommendation: yes.
2. **Owner:** should side calls also enter `usage_log` (so `/router cost` and
   budget pacing count them)? Recommendation: no. Pacing would change behaviour,
   which needs its own plan (`2026-11-25-budget-pacing-counter.md`).
3. **Kind name** for classifier records: `classifier` (proposed). No other kind is
   needed for the cases above.
