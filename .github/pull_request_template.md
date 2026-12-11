<!--
One problem per PR. Read AGENTS.md first (sections 4, 5 and 8 apply to every PR).
Delete comments you do not need.
-->

## Problem

<!-- What is wrong or missing, and how did you notice? Link issues with
"refs #123"; do not use closing keywords unless the merge should close the issue. -->

## Solution

<!-- What does this PR change, and why this way? Name the files or modules.
If it makes an architecture decision: link the Proposed ADR and the plan
(AGENTS.md section 11). -->

## Red evidence

<!-- For a feature or bugfix: the new or changed test, and how it failed before
the fix (AGENTS.md section 4). Paste the failing assertion, or the command and
its output. If a test is impossible (docs, pure config), say why. -->

## What this PR claims, and how to verify it

<!-- Every promise in the title or body, with the command or test that proves
it. A reviewer will check these against the running code. -->

## Checks

- [ ] One problem only (no unrelated changes, no drive-by refactors)
- [ ] `npx tsc --noEmit`, `npm run lint`, `npm run format:check` clean
- [ ] `npx vitest run` green, and `npm run test:coverage` with thresholds unchanged
- [ ] `npm run build` clean
- [ ] No concrete model named in shipped source or default config (AGENTS.md section 9)
- [ ] Docs and comments are in English (AGENTS.md section 3)
- [ ] I did not use `--no-verify`, and I did not edit the hook, the CI job or the ruleset
- [ ] This PR does not create a tag, a release or a publish (AGENTS.md section 1)

## AI assistance

<!-- Required. Pick one and fill in the details. -->

- [ ] No AI tools were used for this change
- [ ] AI tools were used: <!-- tool and model, and what for: code, tests, docs, review -->
- [ ] I have read and understand every changed line, and ran the gates myself
