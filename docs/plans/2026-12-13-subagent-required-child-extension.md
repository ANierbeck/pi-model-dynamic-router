# Subagent required-child-extension registration

- **Status:** approved (owner decision 2026-12-13: Option A) — in progress since 2026-12-13
- **Problem:** Foreground children of pi-subagents inherit the parent session's
  model string. A session running on `router/dynamic` — the virtual model this
  extension registers — hands its children a model they cannot resolve:
  pi-subagents launches children with `disableAmbientExtensions`, so the router
  extension (and with it the virtual model) is absent in the child and the
  launch dies with "Model not found" before the first prompt. Observed
  2026-12-13 with reviewer/worker children of this repo's sessions; children
  launched with a concrete model worked.
- **Solution:** The router registers itself in pi-subagents' required-child-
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
- **Open decisions:** none. The owner picked Option A on 2026-12-13.
  `requireForAllRunners` stays off (documented design choice above — with it,
  external-runner launches would be rejected outright instead of keeping
  their current behaviour).
- **Verified against:** commit f3bd105 (main, 2026-12-13); pi-subagents bundle
  at ~/.pi/agent/npm/node_modules/pi-subagents — chunk-YARY7JWU.js
  (registry/snapshot contract) and the child-launch path, read 2026-12-13;
  pi host 1.10.0 docs/extensions.md (session_start/session_shutdown events).
  Not checked: the child process actually loading dist/index.js end-to-end —
  that requires a live pi-subagents launch; the plan relies on the registry
  contract plus the fact that the child loads the same extension file the
  user configured. The wiring is covered by the intercom-verified manual
  observation once shipped.
- **Tests (red-first, AGENTS.md §4):** `test/required-child-extensions.test.ts`
  pins the replicated v1 contract (store creation, frozen snapshot shape,
  no-overwrite, malformed-store fail-open, id hygiene, dispose semantics,
  src-layout fail-open of the entry-path resolver).
  `test/required-child-extensions-wiring.test.ts` boots the extension and pins
  that `session_start` registers for the session id and `session_shutdown`
  disposes it.
