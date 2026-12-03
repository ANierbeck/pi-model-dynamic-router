# 2.0.1 patch candidates: reproduction

**Date:** 2026-12-03. Plan: `docs/plans/2026-12-03-patch-2.0.1.md` (step 1).

**Verified against:** `main` @ `07c9958`; the owner's `~/.pi/logs/router.log`
(82 k lines), `~/.pi/logs/classifier-decisions.jsonl` and its two rotations
(records 2026-11-19 to 2026-12-03), the owner's `router-config.user.json`
(Laya enabled, `mode: active`), `~/.pi/logs/laya-sidecar.log`; pi 1.8.0
`docs/providers.md` ("OpenRouter").
Not checked: a live session that triggers the chain on purpose; whether Pi's
background refresh is what changes the registry between probe and chain (the
host doc says Pi refreshes in the background at startup; the log timing fits,
but no registry snapshot was taken).

## C1. "Classifier falls back while Laya runs" — ruled out as a routing defect, one log defect confirmed

The 239 `returning fallback` lines in `router.log` look like routing failures.
The decision log says otherwise. Of the 107 records with
`reason: "no classifier answered"` (all three files):

| `stage` | records | meaning |
| --- | --- | --- |
| `comparator` | 87 | detached background chain of the live A/B; Laya already decided the route |
| `observation-comparator` | 3 | same, for the momentum observation |
| `observation` | 2 | momentum observation chain, not routed |
| `fallback` | 15 | a real routed fallback |

All 15 real fallbacks are from 2026-11-27 and 2026-11-28 (the 2.0.0 launch
days: Laya timeouts of 1500 ms, a sidecar that was not up yet, and three
records from the work container, which has no Laya and no OpenRouter key). None
since 2026-11-28 21:07. Today's four lines (17:16, 17:21, 18:30, 18:51) are all
comparator records. So the routed decisions are fine; the earlier worry came
from reading the `router.log` line without its stage.

**Defect confirmed (log only):** the comparator chain reports its routine
failure through `errorLog("... returning fallback")`. At the shipped
`log_level` an error line is always visible, and the text claims a fallback
route that never happened. Fix: the comparator logs at info level with its
own wording. Red-first: `test/laya-chain.test.ts`, "a failing comparator chain
is not logged as a routing fallback" (red: `errorLog` was called with
"returning fallback").

## C2. `scaledown/toolcall:free` answers HTTP 400 on every classification — confirmed, root cause found

The request is fine for every other model; this one only works with a `tools`
array. It was tried 21 times in `router.log`, always in third position of a
chain with `source=discovered`.

Two causes, one per layer:

1. **Probe sees an old registry (not fixed in 2.0.1).** At 18:09:59 in process
   74477 the scan-time probe logged `not in pi registry — skipping` for
   `flint-latest`, `flint-v1.1` and `scaledown/toolcall`, then
   `0 working model(s) cached: (none)` (the other candidates were rate limited
   with 429). 46 s later the runtime chain found the same three refs through
   the same `registry.find`. Pi 1.8.0 refreshes the OpenRouter list in the
   background at startup, so the probe runs against the list saved by the
   previous session and misses models that appeared since (they first show up
   in the log on 2026-12-02). With the probe's quality check skipped, the
   models were never rejected.
2. **The runtime chain never learns (fixed in 2.0.1).** An empty probed list
   makes the chain run in `discovered` mode, which the code calls "the lazy
   probe". The probe feeds failures into `model-health`; the chain did not, so
   `selectClassifierCandidates` ranked the same dead candidate in the same slot
   on every classification.

Fix: in the lazy modes (`discovered`, `static-free`) the chain records a failed
candidate with `recordModelFailure` and a success with `recordModelSuccess`,
so a candidate that fails twice in a row is skipped (health decays after
15 min, so it gets another chance). Router-side errors (`TypeError` and
friends) are not counted against a model, as in the probe. Probed,
user-configured and pinned lists are not touched.

Red-first: `test/classifier-cloud-path-defects.test.ts` (D6). Red against
the unfixed chain: the dead candidate was called on every one of 5 runs
(expected 2) for provider errors and on 4 of 4 runs for timeouts (expected 2).
Mutation checks on the fix: dropping the success reset turns "a success resets
the streak" red; learning for every source turns both "leaves a probed list
alone" and "leaves a user-configured list alone" red (the first version of
those two tests counted calls only and let that mutant survive; they now also
assert the health store is untouched).

**Not fixed, moved out of 2.0.1:** cause 1. Re-running the probe after Pi's
refresh needs a host signal or a changed scan lifecycle, which is not a
backward-compatible one-liner. Candidate for 2.1.0 (own plan, AGENTS §11).

## C3. Free-tier classifier timeouts — same fix as C2

`recursive/flint-latest:free` and `flint-v1.1:free` timed out at 15 s on
2026-12-03 (18:11 to 18:51), twice per chain, in the same slots every time. They
were reached through the same lazy `discovered` path, so the C2 fix removes
them after two failures. No separate change.

## Not candidates

- `claude-bridge` empty responses (a known symptom of the 5-hour limit).
- The 429s from `google/gemma-4-*:free` and `baidu/ernie-5.5-flash-preview:free`
  (provider rate limits; the chain advances correctly).

## PR #229 review round (red-first)

Sourcery found six defects in the first fix; all were reproduced red against
`dc173a3` before the second commit (`test/classifier-cloud-path-defects.test.ts`
D6, `test/laya-chain.test.ts`, `test/classifier-probe-this-binding.test.ts`):

| Finding | Red evidence | Fix |
| --- | --- | --- |
| Classifier outcomes moved the routing health | `isClassifierUnhealthy is not a function` | own `classifier_health` store |
| Detached comparator taught the chain | 2 provider calls instead of 3 | comparator holder never learns |
| Static-free tier kept retrying | `expected 4 to be 2` | unhealthy filter covers both lazy tiers |
| Missing completion never counted | `expected 4 to be 2` | `!result` records a failure |
| `TypeError: fetch failed` read as router bug | `expected true to be false` | `isRouterSideError` exempts transport TypeErrors |
| Momentum observation blamed on Laya | wording assertion | `observe` flag reaches the nested holder |

Two guards added on the way, red first: a 429 does not count (`expected 2 to be
4`), and the filter never empties the chain (`expected 8 calls, got 4`).

## Release review round (2026-12-03, red-first)

The §1 reviewer (verdict: ready to merge, no Critical/Important findings)
raised three Minor notes and one over-absolute comment; all were fixed:

| Finding | Red evidence | Fix |
| --- | --- | --- |
| A missing host seam (`undefined` completion) was recorded against the model | `expected 2 to be 4` | `!result` no longer records a classifier failure (router-side) |
| `model-health.ts` comment claimed routing health never hears classifier outcomes | comment only | qualified: the scan-time probe still feeds routing health |
| `quota` maps to `http-429` and exempts permanent quota states | comment only | assumption documented at `classifyError` |
| Health filter + `cfg.exclude` ordering | none (contrived) | accepted: exclusion dominates; "never empty" means the health filter |

Not fixed in 2.0.1 (behaviour change, 2.1.0): scan-time probe quality failures
still land in routing health (`classifier-cloud-probe.ts`); aligning them with
`classifier_health` is tracked in `TODO.md`.
