# Tell the serving model its own name

**Status:** in progress (2027-01-01) — implemented and reviewed, in PR #276;
merge and the live bridge check are open.

## Problem

Behind `router/dynamic` a model cannot tell which model it is. The host prompt
and `PI_PROVIDER`/`PI_MODEL` name `router/dynamic`. Models that sign their work
(commit trailers, PR texts) then guess. Reported case (another session,
2026-12-31, not re-checked here): `mistral-5-0-flash` via mistral-bridge wrote
two commits with the trailer `claude-sonnet-5-6`.

Auditing after the fact needs no change: Pi stores `provider`/`model` on each
assistant message (also reported by that session, not re-checked).

## Solution

Add one line to the system prompt of each request the router forwards:

> You are currently served by `<provider>/<model>`.

- **Where:** `hostStreamSimple()` in `src/stream-proxy.ts`. It is the one call
  that both `tryStream()` and `serveCacheWarm()` use, so a warm request keeps
  the same prefix as the turn it warms. Each cascade candidate gets its own
  name.
- **How:** the router receives a `TranscriptContext`; the prompt is in system
  messages, not in `context.systemPrompt`. Copy the leading system message and
  add a named section (`router_served_model`) with the line. Pi renders
  sections after the content, and both bridges read the prompt through
  `getSystemMessageText`, which includes sections. The input context and the
  stored transcript stay unchanged.
- **No leading system message:** forward unchanged.
- **Setting `context.systemPrompt` instead is wrong:** `normalizeContext()`
  would put a second system message in front of the existing one, and the line
  would lead the prompt.

### Effects

- **Prompt cache:** the line is constant per model. The prefix changes only
  when the model changes, and caches are per model.
- **Bridges:** mistral-bridge already rebuilds its session on a model switch,
  before it compares the system prompt digest. The claude-bridge digest path
  was not traced; verify that an unchanged model keeps its session.
- **Window estimate:** the planner counts the context without the line (about
  20 tokens, from its length). It also ignores system-message sections and tool
  declarations altogether; that is a separate problem, not part of this plan.

### Limits

The line gives the model the right name. It does not force the model to use it:
a model can still copy an older trailer from the history.

### Out of scope

- `PI_PROVIDER`/`PI_MODEL` in the bash tool (needs a `BashSpawnHook` override).
- Delegation calls (`bulk_read`, `worker_step`) and `ask_vibe`.

## Open decisions

None. Decided by the owner on 2027-01-01: the bare line without an additional
attribution instruction, always on, no config key.

## Verified against

`9e01927` (main), pi 1.12.0, the installed `pi-claude-bridge`, local
`pi-mistral-bridge` at `1e885a2`.

## Implementation steps

1. [x] Add `test/served-model-prompt.test.ts`. Driving tests cover a normal
   request, a cascade fallback and a cache warm; verification tests cover no
   leading system message, preserved sections and an unmutated input context.
   The driving tests must fail because `router_served_model` is absent. The
   cache-warm case lives in `test/honor-pi-cache-warming.test.ts`, which enters
   through the registered group provider; the other harness bypasses the warm
   path.
2. [x] In `src/stream-proxy.ts`, copy the leading system message and set its
   `router_served_model` section to
   `You are currently served by ${model.provider}/${model.id}.` Pass the copy
   through both the runtime and provider-fallback branches of
   `hostStreamSimple()`. Without a leading system message, forward the original
   context unchanged.
3. [x] Re-run the focus test, then `npx tsc --noEmit`, `npm run lint` and
   `npm run format:check`.
4. [x] Run `npx vitest run`, `npm run test:coverage`, `npm run build`, the
   sidecar build/tests and both npm audits. Update the CHANGELOG and the
   AGENTS.md suite ratchet if the test count changes.
5. [x] Review and commit locally. Push, PR, merge and release need separate
   owner approval.
6. [ ] After implementation, live-check mistral-bridge and claude-bridge by
   asking the serving model which model serves it.
