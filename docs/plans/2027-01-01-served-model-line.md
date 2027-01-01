# Tell the serving model its own name

**Status:** proposed (2027-01-01) — design only, no code. The owner asked for
this approach (relayed through a peer session); the design below is not yet
approved.

**Verified against:** `9e01927` (main), pi 1.12.0, the installed
`pi-claude-bridge`, local `pi-mistral-bridge` at `1e885a2`.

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
  20 tokens).

### Limits

The line gives the model the right name. It does not force the model to use it:
a model can still copy an older trailer from the history.

### Out of scope

- `PI_PROVIDER`/`PI_MODEL` in the bash tool (needs a `BashSpawnHook` override).
- Delegation calls (`bulk_read`, `worker_step`) and `ask_vibe`.

## Steps (after approval)

1. Red-first tests: the forwarded context carries the served ref; the input
   context is unmutated; a cascade fallback names the second model; a cache
   warm gets the same section; no system message means no change.
2. Implement in `hostStreamSimple()`.
3. Gates, CHANGELOG, review.
4. Live check through mistral-bridge and claude-bridge: ask the model which
   model serves it.

## Open decisions

1. Wording: the bare line (recommended), or with "Use this name when you
   attribute your own work."
2. Always on (recommended), or a config key to switch it off.
