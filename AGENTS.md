# Agent Rules — pi-model-dynamic-router

> These are **hard rules** for any AI agent working in this repo. Pi loads
> `AGENTS.md` (and `CLAUDE.md`) automatically at session start, so these apply
> to every session, every agent, every fork. Violating them is a process
> failure, not a style preference.

## 1. Release & Publish — REQUIRES EXPLICIT USER APPROVAL

**The user decides when software is released. Not the agent.**

- **Never** create a git tag, a GitHub Release, or run `npm publish` (directly
  *or* via a workflow trigger such as `gh release create`) without the user's
  **explicit, release-specific** approval. The approval must name the concrete
  release (e.g. "release 1.5.1"). General agreement like "weiter so", "yes do
  it", "ok", "like last time", or a clean CI is **NOT** approval.
- The normal flow **stops after** "commit + PR + verify CI green + merge"
  (see §8 — `main` takes no direct pushes). The next
  step (tag / release / publish) is **always a question to the user**, never an
  action. Ask with the concrete version number, not a generic "shall I tag?".
- A published npm version **cannot be deleted**. Treating a silent
  auto-publish as recoverable is wrong — the damage is permanent. This is why
  the rule exists. (Incident 2026-08-28: v1.5.0 was published to npm without
  approval; the rule already existed in memory but was ignored. Hence this
  file.)
- If unsure whether something counts as a release action: **ask first, do not
  act.** Tagging, `gh release create`, `npm publish`, and triggering a publish
  workflow are all release actions.
- **Release builds ship with a quiet log level: "warn" or "error"** (owner
  rule 2026-10-02). Before a release is proposed, verify that the shipped
  `router-config.json` sets `log_level` to `"warn"` or `"error"` — this is
  the effective default for everyone installing the package. The gate is
  automated: the `config-release-log-level` case in
  `test/consolidated-config-pins.test.ts` fails the suite on a regression. Local dev verbosity is unaffected (the user-level
  `router-config.user.json` overrides it, and `ROUTER_LOG_LEVEL` overrides
  both).
- **Code review must be clean before a release is even *proposed*** to the
  user. Use the `requesting-code-review` skill from the **pi-superpowers**
  extension — it is NOT in this repo's own `skills/` directory (that only has
  `content-based-router` and `router-login`); it ships with the pi-superpowers
  extension and your session's skill listing gives its exact file location.
  Read that skill's `code-reviewer.md` template and fill in all of its
  placeholders, not just the SHAs: `{WHAT_WAS_IMPLEMENTED}`,
  `{PLAN_OR_REQUIREMENTS}`, `{DESCRIPTION}`, `{BASE_SHA}`, `{HEAD_SHA}`.
  `{BASE_SHA}` is the last release tag (`git describe --tags --abbrev=0`), or
  `origin/main` if no tags exist yet; `{HEAD_SHA}` is `HEAD`. Dispatch the
  filled-in prompt with the `subagent` tool using the builtin `reviewer` agent
  (fresh context) — the skill's own `pi -p "..."` instruction is a fallback
  for sessions without a subagent dispatch tool, which does not apply here.
  No Critical or Important findings may remain open. A clean review is NOT
  itself approval to release — it's a prerequisite, not a substitute for the
  user's go-ahead.

## 2. Single source of truth for rules

- Rules that govern agent behavior belong **here** (versioned, reviewable,
  loaded every session) — not only in agent memory (which is per-context and
  can be missed). The release rule above is the canonical source. Memory
  entries may reinforce it but do not replace it.
- If a rule needs to change, change this file in a commit — don't quietly
  update only memory.

## 3. Documentation language

- **All documentation and comments must be in English** — code comments,
  JSDoc, Markdown (README, TODO, CHANGELOG, this file), commit messages, type
  definitions. Rationale: international project. (Existing German prose was
  translated to English in v1.4.0-era cleanup; new German comments are a
  regression.)
- Exception: short project shorthand tokens (`Ü1`, `A2`, `F3`, etc.) stay as-is
  — they're names, not prose. User-facing chat in German is fine (that's the
  user's language, not project documentation).

## 4. Tests & verification before push (TDD — owner decision 2026-10-04)

- **Red-first is mandatory.** Every regression test for a new feature or
  bugfix must be observed **RED against the unfixed implementation** before
  the implementation lands, and the report names the red evidence. A test
  that has never failed is untested itself — green-at-birth is exactly how
  the calculate-score contract pin went stale silently (suite hygiene round,
  PR #16). Exceptions (docs-only, pure config) are stated explicitly in the
  report, never implied.
- `npx tsc --noEmit` and `npm run lint` must pass before committing
  non-test-only changes. The lint gate is a ratcheting baseline
  (`scripts/lint-baseline.json`, `docs/plans/2026-11-04-lint-gate.md`): new
  findings fail, and a fixed finding must lower the baseline and
  `CEILING_FINDINGS` in `test/lint-baseline.test.ts` in the same change
  (`npm run lint -- --write` regenerates the baseline; `npm run lint:fix`
  applies the auto-fixes but leaves the baseline stale until `--write` runs).
  The pre-push hook runs the same gate after the secret scan; it skips with
  a notice when the working tree is not what is being pushed (another ref,
  or uncommitted changes in the lint inputs), and CI stays the authority.
- `npx vitest run` must be green (the exact count ratchets with every
  round — as of the v2-r3 taxonomy migration + output-reserve fix + review fixes +
  decision-log prev + laya probabilities (+ validation) + laya background
  comparator + laya pair stats + the main-line rounds merged in (Sourcery
  PR #74: terminal :free tag, credential-pair redaction, control-sequence
  stripping, ordinary-429 body logging; unprofiled models rank last incl. the
  PR #75 review round; dependency-lock security guard; host 1.4.0 alignment
  with forwarding-exception termination, host-realistic stream fixtures and
  the PR #79 review round; fallback-exit characterization; turn-decision join; pool replay layout; the laya-spike review round
  (pool-record scope, first-sample metrics, demoted-top ranking reasons,

  isRoutingRecord readers, prototype-key group checks; resolveForStream wiring pin; planning reasoning column + require_score_column + min_score + review round; the 2026-11-01 merge-review round on laya-spike (token-estimator toolCall/thinking regression, classifier_laya loopback+warn-and-disable validation, stale-groups-fingerprint load guard, lazy decision pool, capability-column data cache, pack/build sync pin); redundancy report + ratchet gate; hygiene phases 1-3 (root/docs tidy, shipped docs on the five-group layout, skill allowlist gate, plan index + completeness gate, ownership map, TODO split) plus the Sourcery round on them; hygiene phases 4-5 (one extension-context harness instead of 43 copies, one decision-log reader for six scripts, shared script CLI helpers, duplicate-name cleanup, duplicateFunctions pinned at 0) plus the PR #85 review round (unbounded-NaN row drop, remaining arg parsers migrated, harness comments corrected); delegation sub-call no longer hijacks the turn model (sub-call scope); hygiene Phase 4 Step 4 test deletions; sub-call scope per async chain (post-merge review); orchestrator mutation triage slice 1 (HINT/classifier wiring, 74 tests) on top of the sub-call scope fix; pi 1.5.0 host alignment + node-engines guard + lint gate (baseline 1217 findings, 299 entries) + free-tier `exclude_models` globs; prettier format-gate tool + import-scaffolding skip in the redundancy metric + the fixture-dedupe rounds + the one-time reformat with CI/hook enforcement (repeatedBlocks 45 → 30, lint baseline 919 → 915) + lint burn-down S4, explicit return types (lint baseline 915 → 803 findings, 159 → 123 entries) + lint burn-down S5 (baseline → 0 findings / 0 entries, CEILING_FINDINGS 0 — the gate now fails on any new finding) + mutation slice-2 test round batches 1-2 (driveStream cascade/overflow/breaker pins, collapse guards, pre-flight skip reasons, post-wait retry block) + the pinned-turn category memory fix + the stream_threw breaker evidence (ADR-0029) + the virtual-model spike's shadow report; mutation-triage seams closed (PR #129); vitest 5 (PR #130); lint S5 slices 1-2 (PRs #131/#132) and slice 3 + review round (PR #133); mutation N11 metrics/routing remainders (27 pins + getM model_metrics guard); Laya classify timeouts (strike counter + the step-4 chain pins); Laya model artifact (manifest, `pi-laya-model` installer, head parity gate) and the `/health` identity (router + reference sidecar, `/router status` mismatch warnings) the router-laya-install skill, and the integration contract + config schema + `integrations.laya` rename + its Sourcery review round; the `/router status` Integrations section and `/router config integration`; the free_models snapshot fingerprint; the model-map variant audit (3335 passing / 3 skipped); fresh-session
  suggestion 5c (task-type balancing, PR 2026-11-19: trigger contract
  `decideFreshStart`, the 5b-hint surfacing, the `/router fresh` handover
  race — skeleton fail-open, summary via the verified host `SessionCompactEvent`;
  3605 passing / 3 skipped); the pi 1.6.0 host alignment, the footer status
  line and honoring Pi's `cacheWarming` incl. its review round (3643 passing / 3 skipped);
  the `--continue` group restore incl. its review round (3662 passing / 3 skipped);
  the virtual-models migration step 2 (selection layer, old-session migration,
  pin-only `set_model_from_group`) incl. its two review rounds, then the `:use-static` drop (ADR 0037:
  the keyword classifier's tests went with it; 3703 passing / 3 skipped) + step 3 branch-state (3721 passing /
  3 skipped) + step 5 workaround removal (served-group writer, Router group
  copy removed) incl. its review round (decision-log prevTurn, /router current
  mark; 3731 passing / 3 skipped) + the per-request, per-session state-write
  batch with its stream-open commit and the footer's routed group after a
  restart (3744 passing / 3 skipped) + the busy-session `/router fresh` and
  long-turn `worker_step` plans (3783 passing / 3 skipped) + the pi 1.7.0
  host alignment (3804 passing / 3 skipped) + the Laya sidecar agent-dir fix
  and the pi 1.8.0 host alignment with the minimatch #53 floor (3853 passing /
  3 skipped), and the pre-release review fixes t1–t4 (empty-candidate walk
  terminates, literal prompt tokens, breaker tuning re-synced, UTF-8 body
  reads; 3859 passing / 3 skipped), and the builtin-provider denylist synced
  with Pi's catalog (3861 passing / 3 skipped) + the pi 1.10.0 host alignment
  incl. the Ollama merge's picker-field round-trip (3884 passing / 3 skipped)
  + the orchestrator false-kill pins with the silent-skip hang fix (3930
  passing / 3 skipped) + the orchestrator pin round batches 1–6 first pass
  + the PR #241 review pins and ledger repair + the pin-round follow-up
  (4023 passing / 3 skipped) + the subagent required-child-extension fix
  incl. its Sourcery review round (snapshot merge, bulk_read credential guard;
  4042 passing / 3 skipped) + the score-store retention fix (scrapes apply
  as a diff, incl. its review round + the GDPval identity join with the raw
  `gdpval_unjoined` store + its review round; 4107 passing / 3 skipped) + the capability columns read from the AA models page with the drift alarm, the per-row stale-column retention and the re-baseline and its re-review minors (4167 passing / 3 skipped) + the effort-level stores and `/router levels` + the pool-relative group floors and caps, ADR-0040 + the Briefcase-based GDPval estimate, ADR-0041 (4327 passing / 3 skipped) + the versioned-ref and fallback-visibility fixes incl. their review guards (PR #260; 4336 passing / 3 skipped)
  + the pi 1.11.0 host alignment (4336 passing / 3 skipped)
  + the vite Dependabot #54 lock refresh and security-floor pin (4337 passing / 3 skipped)
  + the semver GHSA-rfgr-cjwv-66j6 override and security-floor pin (4338 passing / 3 skipped)
  + a dead-end walk that compaction would fix now asks Pi to compact
  incl. its review round (4352 passing / 3 skipped)
  + the 2.1.0 pre-release review fixes (4364 passing / 3 skipped)
  + the pi 1.12.0 host alignment (4364 passing / 3 skipped)
  + the code-scanning round: logger rotation race and line breaks, read guard on one handle (4370 passing / 3 skipped; sidecar `node --test` 39 passing)
  + credential redaction on the router.log write path (4377 passing / 3 skipped)
  + the minimatch Dependabot #56 and ws lock refresh and security-floor pins and the locale-independent numbers (4380 passing / 3 skipped)
  + the release-review rotation-diagnostic fix (4382 passing / 3 skipped;
  sidecar `node --test` 40 passing)
  + the served-model system-prompt line (4387 passing / 3 skipped;
  sidecar `node --test` 40 passing)
  + the transcript window estimate and tool guards (4390 passing / 3 skipped;
  sidecar `node --test` 40 passing);
  do not lower the
  bar to a count).
  Don't lower the `coverage.thresholds` in `vitest.config.ts` to unblock a
  red run — fix the actual regression.
- New features/fixes get a regression test that actually exercises the fix
  (non-vacuous — see the "Ü1 invariant test" incident where a test passed
  vacuously and had to be rewritten, roborev job 308). Red-first makes the
  non-vacuous requirement verifiable: if you cannot drive the test red, it
  does not exercise the fix.

## 5. Commit conventions

- Conventional-Commits-style prefixes: `fix:`, `feat:`, `test:`, `docs:`,
  `refactor:`, `chore:`, `release prep:`.
- Batch related fixes into one commit where they belong; don't split a single
  logical change across many tiny commits.
- Commit message body explains *why* (the bug, the symptom, the evidence),
  not just *what*.

## 6. Don't touch Pi's models.json / don't overwrite existing registrations

- `pi.registerProvider` REPLACES the provider's `models` array wholesale (it
  does not merge). Never register a provider with a partial model list when it
  might already be registered with more models — check
  `getRegisteredProviderIds` first (the Ü1 invariant). This bit us in v1.5.0
  development (roborev job 302) and is now enforced in
  `registerFreeModelOnDemand`.
- **The router never registers models Pi does not know** (ADR-0021, owner
  decision 2026-10-02). Pi's registry (builtin catalog + models.json) is the
  single source of truth for the cloud model inventory; the router only
  enriches and uses what Pi already resolves. Registering scan-discovered
  models was the root cause of the Mistral 422 "store" errors (29 invented
  Mistral registrations, OCR/audio models registered as chat models). The
  only registrations left: local Ollama (no Pi discovery mechanism; LM
  Studio was never registered), explicitly-configured `free_models` on
  demand, and the router's own virtual group providers.

## 7. Boyscout Rule — leave the code better than you found it

- If we find code smells, bugs, or other defects while changing or reviewing
  code, we **fix them too** — even when fixing them was not the original
  review/coding task. Finding a defect and merely reporting it is not enough;
  findings left in a report rot.
- This deliberately goes beyond the §1 review gate ("no Critical or Important
  findings may remain open"): Minor and cosmetic findings (smells, dead code,
  misleading names or comments) are also fixed, not filed away.
- Every fix meets the same bars as any change: §4 (tsc + suite green,
  regression test for bug fixes) and §5 (commit conventions). Small, local
  cleanups may ride along in the task's commit when they belong to it;
  anything standalone gets its own `fix:`/`refactor:` commit whose body names
  the defect and where it was found.
- The only escape is an explicit blocker: the fix would require a
  release/publish decision (§1) or an owner decision. Then the finding is
  surfaced to the user with a concrete plan — it never silently disappears.
  Size alone is never a blocker; a fix too large for the current commit gets
  its own dedicated commit on the same branch.

## 8. Protected `main` & secret scanning

- `main` is protected by the GitHub ruleset "Protect main" (owner decision
  2026-10-03): no direct pushes, no force pushes, no deletion. Every change
  lands through a pull request whose required checks `test` and
  `secret-scan` are green. There is **no bypass, not even for admins** —
  agents act with the owner's token, so an admin bypass would be a bypass
  for every agent.
- Flow: feature branch → `git push -u origin <branch>` → `gh pr create` →
  required checks green → **verify external reviews (below)** → `gh pr merge`.
  Batch related commits into one PR (§5) instead of opening one PR per commit.
- **Read and verify every review posted on the PR before merging** (owner
  decision 2026-10-04). Required checks are not the whole gate: automated
  external reviewers — Sourcery, and any other app review — must be read
  and resolved BEFORE `gh pr merge`, even when their check is advisory
  (non-required). Fetch them via `gh api --paginate` on ALL THREE endpoints:
  `repos/<owner>/<repo>/pulls/<n>/reviews` (review summaries),
  `repos/<owner>/<repo>/pulls/<n>/comments` (inline review comments), and
  `repos/<owner>/<repo>/issues/<n>/comments` (general PR conversation
  comments — bots and humans can post findings there too). Every finding is either
  fixed in the PR (with §4 bars) or explicitly justified as not-a-defect
  in the report to the owner — a PR is never merged while a review
  comment sits unread. Incident 2026-10-04: PRs #3 and #4 were merged with
  unread Sourcery findings; both happened to be already addressed, but
  that was luck, not process.
- **This repository is public: every push is a publication** — on any
  branch, before any review or merge. The versioned pre-push hook
  (`.githooks/pre-push`, wired by `npm install` via `core.hooksPath`) is
  the only layer that runs *before* publication. It scans every commit
  being pushed, not just the final tree, because both 2026-10-03 leaks (a
  webhook URL and a live provider API key) had been removed from the tree
  by later commits while staying in the published history.
- **Never bypass the hook** (`--no-verify`), and never edit or disable the
  hook, the CI job or the ruleset to get a push through. A finding means
  the content of the offending local commit must be fixed (e.g.
  `git rebase -i`) before pushing.
- Forbidden references (home paths, tailnet hosts, webhook URLs, the
  owner's other projects) are maintained in ONE list,
  `scripts/forbidden-patterns.ts`, shared by the tree guard and the range
  scan. Generic credentials are gitleaks' job; a gitleaks false positive
  goes into `.gitleaksignore` with a comment, and only after confirming
  that the match is not a credential.
- History rewrites (`git filter-repo` + force push) require the owner's
  explicit instruction. The ruleset is disabled for exactly that operation
  and re-enabled immediately afterwards.

## 9. No hardcoded models — derive everything from what Pi uses

- **Owner rule 2026-10-06 (ADR-0025):** shipped source and shipped default
  configuration must not name a concrete model (ref, id, slug or family) in
  any position where it can **admit** a candidate, **select** a model
  (classifier, escalation, fallback), **rank** it (cost sentinels, quality
  order) or **exclude** it. This includes the flow that decides which model
  to use — the classifier is the most consequential selection in the router.
- Candidate pools, classifier/fallback choices, free-model sets and cost
  ordering are **derived** from Pi's registry (inventory, credentials via
  `hasConfiguredAuth`, list prices, capability flags), scan data, probes and
  learned state (ADR-0008) — never assumed.
- Allowed (ADR-0025 §2): (A) provider adapters that describe *how* to read a
  provider, (B) name-keyed annotation tables that only score/identify models
  Pi already supplied and can never admit one, (C) the user layer
  (`router-config.user.json`), where the user's own choices belong.
- The gate is `test/no-hardcoded-models.test.ts` with a **ratcheting
  baseline** (`scripts/hardcoded-model-baseline.json`): the baseline only
  shrinks — it is **closed at 0 entries** (ADR-0025 Phase E, 2026-10-07) and
  the test's ceiling is pinned at 0, so every finding is a new violation.
  Never add an entry to make a PR green — derive instead. Tests may use model
  literals freely.
- Incident that motivated the rule (2026-10-06): a shipped `free_models` list
  was admitted on config presence alone, so users without that provider's key
  got dead candidates in every cheap group and in the classifier chain.

## 10. Dependency security alerts are always evaluated

- **Owner rule 2026-10-06:** every Dependabot alert and every `npm audit`
  finding must be evaluated — never ignored, never batch-dismissed. The
  goal is the smallest possible attack surface for malicious code, so the
  question is always "does this reach us, and how do we remove it?", not
  "is CI green?".
- Evaluate **per alert**: (1) reachability — dev or runtime scope; is the
  package bundled into `dist/index.js` or otherwise shipped (check the
  bundle's `// node_modules/` markers, `files`, `peerDependencies`)?
  (2) exploit preconditions versus how this repo actually uses the package
  (attacker-controlled input, network exposure); (3) fix path, in this
  order: in-range lock refresh, then a targeted bump, then `overrides`
  (they do NOT apply inside a dependency that ships `npm-shrinkwrap.json`,
  e.g. the pi host), then a planned major round, and only last a
  documented accepted risk.
- **Review what a fix actually does.** `npm audit fix` can "fix" an alert
  by *downgrading* a package below the advisory's range — that is not a
  fix. Read the lock diff.
- Verification bar for dependency changes: `npx tsc --noEmit`,
  `npx vitest run`, `npm run test:coverage` with thresholds UNCHANGED, and
  `npm run build` — all green.
- Report the result to the owner per alert class: fixed / not reachable
  (why) / blocked (what unblocks it). Open ones are tracked in `TODO.md`.
  Dismissing an alert on GitHub requires the owner's go.
- Host upgrades (`@earendil-works/pi-coding-agent`) stay deliberate rounds
  (see `.github/dependabot.yml`) — but a vulnerable host-pinned transitive
  dependency is a reason to **schedule** that round, not to ignore the
  alert.
- **Regularly check the pi devDependencies against the installed pi
  version** (owner rule 2026-10-06): `pi --version` vs
  `npm ls @earendil-works/pi-coding-agent`. The 0.83.0 pin once silently
  drifted from the installed host for weeks. On mismatch: deliberate
  alignment round (tsc, suite, coverage thresholds unchanged, build, and
  verify the private reach-throughs still exist). Check at the start of
  larger work rounds and before every release proposal.
- **Every host upgrade re-runs the virtual-model spikes** (owner decision
  2026-11-24, open decision 5 of
  `docs/plans/2026-11-21-virtual-models-migration.md`). Since 2.0 the
  router's only selectable model is a Pi virtual model, so the alignment
  round also runs `spikes/virtual-models/run-router-shape.sh` (starts the
  fake provider itself, runs the two-layer checks) and
  `spikes/virtual-models/run-retry-matrix.sh` (the retry matrix, skipped in
  the 1.6.0 round) against the new host. Both compare the run with the
  recorded Pi 1.6.0 baseline (`spikes/virtual-models/shape-verdict.ts`, the
  `run` table of the matrix) and exit nonzero on any deviation — in either
  direction — on a hang past the cap, or when the fake provider does not
  start; that status blocks the upgrade until the deviation is understood
  and the baseline re-recorded. The shape runner imports Pi from this
  repo's `node_modules`, so it tests the new host only after the
  devDependency bump; the matrix runs the installed `pi` CLI. The result
  goes to `docs/research/`.
- **Code-scanning alerts are evaluated the same way** (owner decision
  2026-12-27). CodeQL findings under Security > Code scanning are read per
  alert, not left open because the check is not required. For each alert:
  (1) is the flagged code shipped (`src`, `index.ts`, the Laya sidecar
  bundle), and is the flow reachable from attacker-controlled input?
  (2) fix it in code where the flow is a real defect, with a test that
  fails first (§4); (3) where the flow is the intended behaviour (an
  installer that downloads what its manifest names), say why in the PR and
  propose the dismissal. Vendored upstream code (`laya-sidecar/src/laya/`)
  is fixed by a local wrapper or documented as a dismissal candidate, not
  edited in place. Dismissing a code-scanning alert requires the owner's
  go, as for Dependabot.
- Before a release is proposed (§1), include the current `npm audit`
  summary and the open code-scanning alert count in the report.

## 11. Plans: one problem, one plan

- **Owner rule 2026-10-25:** a plan document addresses exactly ONE problem
  and its solution — Problem → Solution. A second problem gets its own
  plan, even when it is discovered while working on the first one; the
  plans link each other instead of merging.
- Every plan starts with: **Status** (proposed / approved / in progress /
  done / superseded — with a date), **Problem**, **Solution**, **Open
  decisions** (what the owner still has to decide), and **Verified
  against** (the commit / config the current-state claims were checked
  against). Current-state claims are checked against code, config and
  logs, never written from memory; what was not checked is said so.
- A plan is not a lab notebook. Measurements, experiment and evaluation
  results go to `docs/research/` and the plan links them. Progress updates
  the Status line and ticks off steps — it does not append narrative
  sections.
- When a plan turns out to cover more than one problem, split it before
  continuing. A superseded plan gets a "superseded by …" header and is
  otherwise left untouched as history.
- A plan that drives work is committed. An uncommitted plan cannot be
  reviewed and does not exist for the next session.
- Incident that motivated the rule (2026-10-25):
  `docs/plans/2026-10-11-category-model-alignment.md` grew over four days
  to ~700 lines mixing group renaming, mid-tier ranking, taxonomy, the
  golden set and Laya fine-tuning. Its header still said "Proposed", a
  decided step still said "BLOCKED", one mapping claim contradicted the
  code, the 1:1 group rename it planned silently never happened, and the
  file itself was never committed although the CHANGELOG cites it.

## 12. ADRs are immutable

- **Owner rule 2026-10-26:** an ADR records a decision as it was made. Once
  accepted it is never edited and never receives pointers to later
  documents — not for a wording fix, not for "see also", not for a
  "superseded" marker, not for its Status line.
- To clarify, correct or reverse a decision, write a NEW ADR that cites the
  old one. The old text stays as history. A new ADR changes future
  behaviour only; it does not reinterpret what the old one decided.
- Citations run one way: plans (§11), code comments and newer ADRs may cite
  an ADR; an ADR never cites forward.
- Incident that motivated the rule (2026-10-26): the fallback-naming plan
  proposed "historical ADRs get a pointer" in its docs sweep. That step was
  dropped, and the rule written down so the next plan does not propose it
  again.

## 13. Model use: the expensive model plans, cheap workers do mechanical steps

- **Owner rule 2026-11-21:** the expensive model plans, decides and judges
  (design, review, the final verification). Mechanical steps go to a cheaper
  worker: gate runs, log scans, searches, bulk reads, and applying an edit that
  is already fully specified. A worker step that costs the expensive model its
  full context is a waste of tokens.
- This rule is the standing authorisation for the subagent delegation the
  subagent guidance requires. Delegate only the mechanical part, and keep one
  writer per worktree.
- The plan that measures this and decides how far delegation goes is
  `docs/plans/2026-11-21-long-turn-model-use.md`.

## 14. Development workflow: pi-superpowers skills are the default

The pi-superpowers skills (paths in the session's skill listing; they are not
in this repo's own `skills/` directory) are the default workflow. **Where a
skill conflicts with this file, this file wins.**

**Skill-first rule.** Pi lists only each skill's name and description; the
model decides on its own whether to read the `SKILL.md`, and in practice often
does not. Loading is therefore not left to judgement here:

- At the start of a task, and again at every phase change, look the phase up
  in the table below and **read that skill's `SKILL.md` before acting** (the
  path is in the session's skill listing; `/skill:<name>` forces it). Do not
  work from a memory of what a skill says.
- Prefer the skill's process over an ad-hoc one. A small task is not a reason
  to skip it: `verification-before-completion` applies to a one-line fix too.
- The report names the skills that were read, the way it names red evidence
  (§4). A phase done without its skill is stated as such, with the reason.
- A skill that is not installed is not a blocker. Follow the rule this file
  already carries for that phase (§1, §4, §8, §11, §12).

| Phase | Skill | How it is used here |
|-------|-------|---------------------|
| New feature / behaviour change | `brainstorming` | One question at a time; the result is a design in `docs/plans/` (§11) and, for architecture choices, a Proposed ADR (§12). No code before the owner approved the design. |
| Plan | `writing-plans` | Saved as `docs/plans/YYYY-MM-DD-<topic>.md`, one problem per plan (§11), committed before execution. |
| Isolate | `using-git-worktrees` | Project-local `.worktrees/<branch>` (already in `.gitignore`). Baseline gates must be green before the first task. |
| Execute | `subagent-driven-development` | Mechanical steps go to a cheaper worker (§13); spec and code-quality review go to the builtin `reviewer`. One writer per worktree. |
| Execute in parallel | `dispatching-parallel-agents` | Only for tasks with no shared files and no ordering, each in its own worktree. |
| Every code change | `test-driven-development` | §4 red-first; the report names the red evidence. When listed, the optional `predictive-checks` skill (§4) adds predictions before each check. |
| Any failure or surprise | `systematic-debugging` | Root cause before fix; a fix without a reproduced cause is not accepted. |
| Before any "done" / commit / PR claim | `verification-before-completion` | Quote the gate output; no claims without evidence. |
| Before every PR and before a release proposal | `requesting-code-review` | Builtin `reviewer`, filled-in `code-reviewer.md` template (§1). Reviews are the skill's job, not a read-through by the author. |
| Reviews on a PR | `receiving-code-review` | Verify each finding technically, then fix or justify (§8). |
| End of a branch | `finishing-a-development-branch` | Only push + PR, or keep the branch. A local merge into `main` is forbidden (§8). The skill never tags or releases (§1). |
| Project skills | `writing-skills` | When creating or changing a skill under this repo's `skills/`. |
