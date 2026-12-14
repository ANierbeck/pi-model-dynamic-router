# Subagent required-child-extension registration

**Status:** done (2026-12-14) — merged as PR #245; live check passed (see Steps).

**Problem:** Foreground children of pi-subagents inherit the parent session's
model string. A session running on `router/dynamic` — the virtual model this
extension registers — hands its children a model they cannot resolve:
pi-subagents launches children with `disableAmbientExtensions`, so the router
extension (and with it the virtual model) is absent in the child and the
launch dies with "Model not found" before the first prompt. Observed
2026-12-13 with reviewer/worker children of this repo's sessions; children
launched with a concrete model worked.

**Solution:** The router registers itself in pi-subagents' required-child-
extensions registry at `session_start` (for that session id) and disposes the
entry at `session_shutdown`. The registry is a versioned global store,
`globalThis[Symbol.for("pi-subagents.required-child-extensions.v1")]` =
`{ version: 1, bySession: Map }`; the pi-subagents launcher resolves a
session's required extensions from it when forking a native child, so every
child loads the router and `router/dynamic` resolves there. The router
cannot import the pi-subagents package (not a dependency; unresolvable from
the shipped bundle), so it writes the same v1 contract directly, replicated
from the pi-subagents bundle (chunk-YARY7JWU.js, read 2026-12-13): one
registration per session, a frozen snapshot of frozen entries with exactly
`id` and `path`, id matching `/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/`, path
canonicalized via realpath and verified to be a file, session id trimmed,
non-empty, <=256 chars, no NUL. `requireForAllRunners` is omitted
deliberately: external CLI runners keep their current behaviour. The entry
path is the running bundle itself (`package.json` main: `dist/index.js`,
resolved relative to the running code — the bundled self-reference). Failure
is fail-open: without pi-subagents the store is an unused global; a
malformed or future-incompatible store is reported once and skipped; the
router's own routing never depends on the registration. Children then route
through the router like their parent (classifier cost per child turn —
accepted by the owner with Option A over a user-layer
`subagents.defaultModel`, which would freeze children to one model).

**Steps:**

- [x] Replicate the pi-subagents v1 registry contract in `src/required-child-extensions.ts`
- [x] Register at `session_start`, dispose at `session_shutdown` (`src/event-handlers.ts`)
- [x] Regression tests for the contract and the wiring, red-first in two stages
- [x] Review round (Sourcery, PR #245): append to an existing snapshot instead of skipping, credential guard for `bulk_read`, minimum launcher version documented
- [x] Live check 2026-12-14 (pi-subagents 0.90.0, after reload): a foreground `scout` child of a `router/dynamic` session ran as `router/dynamic:low`, its launch metadata lists `required: ["pi-model-dynamic-router"]` with two effective extensions (was one), and it routed via `claude-bridge/claude-sonnet-5-5` (3 turns, exit 0)

**Review round 2026-12-13 (Sourcery, PR #245):**

- *High, "child agents can expose host files"* — fixed. `bulk_read` reads with raw
  `fs` and ships content to a model, and pi-subagents filters only BUILTIN tools
  against a child's allowlist, so the required-child registration made that path
  reachable from child sessions. `isCredentialPath` now refuses credential
  stores and key material (`.ssh`, `.aws`, `.kube`, `auth.json`, `.env*`,
  `*.pem`/`*.key`/`*.p12`, `.netrc`, `.npmrc`, `.git-credentials`) and says so in
  the answer; the permission-gated `read` tool is the path for those files.
  Residual, by design: any non-credential file stays readable through `bulk_read`
  — that is the tool's purpose, in the parent and in the child alike.
- *Medium, "children cannot load router"* — fixed. The router appends its entry
  to a session's existing snapshot instead of returning early; another
  extension's entries stay untouched, and dispose strips only ours.
- *Medium, "older launchers ignore registration"* — documented, not fixable in
  code: the router cannot detect the launcher version. A launcher that predates
  the v1 registry consumer ignores the entry silently; a launcher whose
  capability ceiling denies extensions fails loudly ("denies extensions but this
  host requires …"). Minimum: pi-subagents 0.90.0, the installed version that
  ships the v1 registry.

**Open decisions:** none. The owner picked Option A on 2026-12-13.
`requireForAllRunners` stays off (documented design choice above — with it,
external-runner launches would be rejected outright instead of keeping
their current behaviour).

**Verified against:** commit f3bd105 (main, 2026-12-13); pi-subagents bundle
at ~/.pi/agent/npm/node_modules/pi-subagents — chunk-YARY7JWU.js
(registry/snapshot contract) and the child-launch path, read 2026-12-13;
pi host 1.10.0 docs/extensions.md (session_start/session_shutdown events).
Live check 2026-12-14 (main `2fc5a35`, after reload, pi-subagents 0.90.0): a
foreground `scout` child of a `router/dynamic` session loaded the router and
resolved the virtual model (launch metadata: `router/dynamic:low`,
`required: ["pi-model-dynamic-router"]`, two effective extensions, exit 0).
Not checked: pi-subagents versions other than 0.90.0, and external CLI runners
(`requireForAllRunners` is deliberately not set, so they keep their previous
behaviour).

**Tests (red-first, AGENTS.md §4):** `test/required-child-extensions.test.ts`
pins the replicated v1 contract (store creation, frozen snapshot shape,
no-overwrite, malformed-store fail-open, id hygiene, dispose semantics,
src-layout fail-open of the entry-path resolver).
`test/required-child-extensions-wiring.test.ts` boots the extension and pins
that `session_start` registers for the session id and `session_shutdown`
disposes it.
