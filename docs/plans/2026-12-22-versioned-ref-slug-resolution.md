# An explicit minor-version ref resolves to the newest same-major slug (glm-5.4 → glm-5-3)

**Status:** in progress (2026-12-22) — owner selected option A on
2026-12-22; red-first implementation is starting. Root cause proven by direct
probe. Sibling plans:
[empty planning group](2026-12-22-planning-group-empty.md),
[resolve fallback not visible](2026-12-22-resolve-fallback-not-visible.md).

**Verified against:** `main` @ `cc4e2c3` (2026-12-22); `src/metrics.ts`
`resolveSlug` (L322; stage order: self-heal → stage 0 model-map → stage
1a/1b LLM/cache hits → stage 2 `matchSlug(ref, scoreKeys)` → stage 3
capability-only `matchSlug`); `src/slug-matcher.ts` `matchSlug` (L314:
exact normalized match → exclusion → token-set fuzzy with the
same-major-newest tie-break ~L390); cache probe
`/tmp/probe-glm-root-cause.ts` (scratch, may be deleted):
`gdpval_scores['glm-5-3'] = 1664.68`, no `glm-5-4` score key, but
`capability_profiles['glm-5-4'] = { briefcase: 1652.44, reasoning: 30.42,
coding: 1393.94 }`; `resolveSlug('openrouter/z-ai/glm-5.4') → 'glm-5-3'`,
`lookupGdp → 1664.68`; a `glm-5.2` ref resolves to `glm-5-2` (exact).
Tests pinning current behaviour: `test/slug-matcher.test.ts`,
`test/slug-matcher-latest-dates.test.ts` (version-less `mistral/zai-glm-5`
and `zai-glm-latest` must keep resolving to `zai-glm-5-3`),
`test/slug-resolution.test.ts`, `test/unified-slug-resolution.test.ts`,
`test/metrics-lookup-fallback.test.ts`, `test/slug-canon-dedup.test.ts`
(`glm-52` and `glm-5-2` stay distinct).

## Problem

A ref that names an explicit minor version — `openrouter/z-ai/glm-5.4` — is
approximated to the newest slug of the same MAJOR version (`glm-5-3`) and
inherits its measured GDPval (1664.68), although the cache holds an exact
capability profile for `glm-5-4`. Root cause: in `resolveSlug` the fuzzy
stage over the SCORE keys runs before the capability-only stage is reached,
and the fuzzy matcher's same-major-newest rule also fires for explicitly
versioned refs — where it picks an OLDER minor (5.3 < 5.4). Score keys and
capability keys are never searched in the same `matchSlug` call, so the exact
capability-only match cannot win. The same-major-newest rule itself is tested
and intentional for VERSION-LESS refs (`mistral/zai-glm-5` →
`zai-glm-5-3`); applying it to versioned refs is the open design question.

## Solution

Two options — owner decides (open decision 1):

- **(A) Exact version tuple first.** Before the fuzzy stage, try an exact
  normalized + exact number-tuple match across the capability-only keys,
  applying the same `variantVeto` the fuzzy stage applies (so e.g.
  `zeta-5-mini` still does not match `zeta-5`). `glm-5.4` then resolves
  to `glm-5-4` and is scored from its capability profile / the ADR-0041
  estimate instead of glm-5-3's measured 1664.68.
- **(B) No downward approximation.** An explicitly versioned ref never
  resolves to a slug with a lower minor version; same-major-newest stays only
  for version-less refs. `glm-5.4` then stays unscored via the score keys
  unless the capability-only stage matches exactly.

Consequence to decide together with the option: under (A) glm-5.4's score
becomes an estimate that can rank ABOVE the measured glm-5-3 value — the
"measured wins over estimated" rule (ADR-0041) must be preserved in
ranking/tie-breaks. Boyscout (§7): the `resolveSlug` JSDoc in
`src/metrics.ts` documents fewer stages than the code has — fix in the same
change. Any option lands red-first (§4) against the pinned tests listed above.

## Open decisions

1. **Decided 2026-12-22:** option A — exact normalized version-tuple match
   over the capability-only keys before the fuzzy stage, with `variantVeto`.
2. **Decided 2026-12-22:** measured-always-wins stays absolute (ADR-0041) in
   ranking and tie-breaks.
3. **Decided 2026-12-22:** version-less refs keep same-major-newest unchanged.
