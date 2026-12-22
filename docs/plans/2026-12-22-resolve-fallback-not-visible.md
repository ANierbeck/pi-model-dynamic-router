# resolve_model_group labels fallback-group candidates as the requested group

**Status:** done (2026-12-22) — tool-output-only scope implemented red-first;
full gates green (4336 passing / 3 skipped), merged in PR #260 (`de5cd4f`).
Root cause proven in code and by a live probe.
Sibling plans: [empty planning group](2026-12-22-planning-group-empty.md)
(the trigger that makes the cascade fire today),
[versioned-ref slug resolution](2026-12-22-versioned-ref-slug-resolution.md).

**Verified against:** `main` @ `cc4e2c3` (2026-12-22); `src/routing.ts`
`Router.resolve` (L1099–1130: primary group first, then the cascade through
`fallback_groups`, returning the fallback's `GroupResolution`);
`src/types.ts:917–922` (`GroupResolution` = `{ selected, candidates, pool? }`
— no group name); `src/model-resolve-glue.ts:66–82` (`resolve` /
`resolveForStream` pass the result through unchanged); `src/tools.ts:215–242`
(`resolve_model_group` formats `"${name}" (${method}) → ${res.selected}`
with the REQUESTED name and method, `details.group: name`); live probe
2026-12-22: `resolve_model_group` for `planning`, `standard`, `design`
and `code_complex` returned the same 8 candidates (`mistral-5-0-flash`
top) — `planning` and `design` are cascade lists.

Post-fix recheck at `de5cd4f` (implementation `de84165`, merged PR #260):
`Router.resolve` starts at `src/routing.ts:1101`; `resolve_model_group` is
`src/tools.ts:203–255`; `GroupResolution` with `group?` and `requestedGroup?`
is `src/types.ts:917–929`. The merge tree is identical to the reviewed PR head
`7706c54`.

## Problem

When the requested group is empty — or its best candidate is unhealthy —
`Router.resolve` cascades through `fallback_groups` and returns the
fallback's resolution. But `GroupResolution` carries no record of which
group actually served, so every consumer labels the result with the REQUESTED
group:

- the `resolve_model_group` tool prints `"planning" (best) → <model>` plus
  a candidate table that actually comes from `code_complex`, and reports
  `details.group: "planning"`;
- `set_model_from_group` pins on the cascaded selection while reporting the
  requested name.

The cascade itself is configured, owner-approved behaviour (health-aware
chain-first cascade, Sourcery PR #67 round) — the defect is only that the
group switch is invisible. Today it fires constantly because `planning` (and
`design`) are empty, so the tool output is actively misleading.

## Solution

Carry the serving group through the resolution:

1. Extend `GroupResolution` with the serving group (e.g. `group`) and the
   requested group (e.g. `requestedGroup`); `resolveGroup` sets the serving
   group, `resolve` sets the requested one and keeps the cascade target's
   serving group when it cascades.
2. `resolve_model_group` names both when they differ, e.g.
   `"planning" (best) — empty, served by "code_complex" (best) → <model>`;
   `details` carry both fields.
3. Audit the other consumers that display a group name (`/router current`,
   the footer status line, `set_model_from_group`, the decision log); per the
   owner decision they stay unchanged — only `resolve_model_group` shows both.
4. Red-first regression tests (§4): empty primary → the tool output names the
   serving group; healthy primary → output unchanged.

## Open decisions

1. **Decided 2026-12-22:** use the Solution wording; `details` fields are
   `group` (serving) and `requestedGroup`.
2. **Decided 2026-12-22:** only the tool output changes; the footer and
   `/router current` stay unchanged.
3. **Decided 2026-12-22:** `set_model_from_group` keeps pinning by the
   requested name.
