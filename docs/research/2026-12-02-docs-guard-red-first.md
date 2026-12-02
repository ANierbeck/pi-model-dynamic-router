# Red-first record: user-routing docs guard

Companion to `docs/plans/2026-12-02-user-routing-docs.md` (AGENTS.md §4, §11).

**What was measured.** `test/docs-user-understanding.test.ts` (24 tests) was run
against the 2.0.0 docs before any doc change (`main` at `7e23f06`):

- 13 of 24 failed: README and PI.md called Laya experimental; PI.md said
  "MLX sidecar", "Experimental, Apple Silicon" and "Cloud-first classification";
  README named Claude 3 models; the README command table lacked `/router fresh`
  and `/router laya`; `docs/how-routing-works.md` did not exist (six page pins).
- The 11 that passed were premises (the shipped config keeps Laya off, the
  subcommand list parses, the rest of the command table is complete).
- After the corrections: 24 of 24 pass.

**Not measured.** Whether the new page is understandable to a first-time user
(no user test was run), and the statements the test cannot check (it pins
numbers, names and ordering against code and shipped config, not prose).
