# Plan: users can understand how the router routes

**Status:** in progress (2026-12-02) — owner approved the docs round on 2026-12-02;
no release is proposed with it (AGENTS.md §1).

## Problem

The 2.0.0 docs state the single facts, but a new user cannot learn from them how
a prompt becomes a model: how models are found, how they are filed into the five
groups, why one model wins a request, and how a prompt is classified (Laya or the
LLM chain). Checked 2026-12-02 against the 2.0.0 tree:

- **No end-to-end explanation.** `docs/routing-flow.md` is a decision tree for
  maintainers; there is no worked example with a concrete prompt and no glossary
  (`category`, `group`, `tier`, `candidate`, `momentum`, `compaction` are each used
  for more than one thing).
- **Wrong statements about Laya.** README and `docs/architecture.md` /
  `docs/config-override.md` call Laya "experimental" (ADR 0035 decided the
  opposite: an installed Laya leads). `PI.md` still says "local MLX sidecar" and
  "Apple Silicon" (the sidecar is ONNX since 2.0) and "Cloud-first classification"
  (local first since ADR 0032).
- **Stale examples.** README names `claude-3-sonnet` / `claude-3-5-sonnet` next to
  the rule "no curated model lists".
- **Incomplete command table.** `/router fresh` and `/router laya` are missing.
- **Group rules contradict the shipped config.** One README sentence puts the
  `code_complex` floor at 1600; the shipped floor is 1630 (cap 1700).
- The doc gates catch removed group names only, never a wrong statement.

## Solution

1. New `docs/how-routing-works.md`, written for users, in the order of their
   questions: models are found → filed into groups → a prompt is classified → one
   model is picked → worked example → "why did I get this model?" → glossary.
   Every number in it comes from the shipped config or the code, not from memory.
2. Correct the wrong statements above in README, `PI.md`, `docs/architecture.md`,
   `docs/config-override.md`, `docs/routing-flow.md` (add the `router/dynamic`
   entry step) and link the new page from README and `docs/README.md`.
3. `test/docs-user-understanding.test.ts` pins the corrected claims against the
   code and the shipped config (red first, see below).

## Out of scope (own plans, §11)

- The README is 1000+ lines; restructuring it is a separate problem.
- Contradictions inside the README that need an owner decision rather than a
  correction (budget pacing for subscription providers, momentum vs. category
  inheritance wording) are listed in the PR, not guessed.
- Releasing: a docs-only change reaches npm only with the next release, which is
  the owner's decision (§1). The README is readable on GitHub immediately.

## Open decisions

- None blocking. The Laya wording ("optional, off until installed, leads once
  installed") follows ADR 0035 and the shipped `integrations.laya.enabled: false`.

## Verified against

`main` at `7e23f06` (2.0.0 + docs-done): `router-config.json`, `src/content-classifier.ts`
(`CATEGORY_TO_GROUP`), `src/commands.ts` (`ROUTER_SUBCOMMANDS`), `src/laya-classifier.ts`.
Red-first evidence: [`docs/research/2026-12-02-docs-guard-red-first.md`](../research/2026-12-02-docs-guard-red-first.md).

**Not checked:** that the page is understandable to a first-time user (no user test); prose the
guard test cannot pin. The classifier step order and the model-retention rule were read from
`src/content-classifier.ts` and `src/stream-orchestrator.ts`, not exercised at runtime. The
review round on PR #225 corrected eleven statements found by reading the code again.
