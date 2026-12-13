// Pre-release review slice t2 (Critical): walkCandidates entered with an
// EMPTY candidate list streamed no terminal event at all — the walk loop ran
// zero times, allErrors stayed empty, so the tail's `if (allErrors.length > 0)`
// never fired and the proxy never received an error, done, or text event.
// Pi's drainStream then waits forever: the user's turn hangs with no output
// and no error. Production reach: every candidate of a group on cooldown,
// blocked or unconfigured at selection time.
//
// Red evidence (pre-fix): run([]) resolves only via the harness's 500 ms
// race with ZERO events of any type.

import { describe, it, expect, vi } from 'vitest';

import { walkStubWorld } from './helpers/walk-stub-ctx.ts';
import { errorLog } from '../src/logger.ts';

vi.mock('../src/logger.ts', async (orig) => {
  const actual = await orig<typeof import('../src/logger.ts')>();
  return { ...actual, debugLog: vi.fn(), routerLog: vi.fn(), warnLog: vi.fn(), errorLog: vi.fn() };
});

describe('walkCandidates with an empty candidate list', () => {
  it('pushes a terminal error event instead of leaving the proxy silent (hang)', async () => {
    const w = walkStubWorld({});
    const { events } = await w.run([]);

    const errorEvents = events.filter((e: any) => e.type === 'error');
    expect(errorEvents).toHaveLength(1);
    expect(errorEvents[0]).toMatchObject({ type: 'error', reason: 'error' });
    // The message must tell the user WHY nothing streamed.
    expect(JSON.stringify(errorEvents[0])).toContain('no eligible candidates');
    // No attempt may open — there is nothing to attempt.
    expect(w.attempts).toHaveLength(0);
  });

  // The error narration is user-visible behaviour (owner decision 2 of the
  // orchestrator mutation triage), so the exact `where` phrasing is pinned:
  // the 2026-12-11 nightly carry-over flagged the four string literals that
  // compose it as NEW undetected mutants (stream-orchestrator.ts L1169,
  // L1171, L1172, L1174) — the pre-existing assertion above (`no eligible
  // candidates`) survives all four replacements. Kill evidence for each pin
  // is in docs/mutation-triage.md (mutation-recheck --tests on this file).
  it('names the group in the terminal error and the routing-stopped log line', async () => {
    vi.mocked(errorLog).mockClear();
    const w = walkStubWorld({});
    const { events } = await w.run([]);

    const errorEvents = events.filter((e: any) => e.type === 'error');
    expect(errorEvents).toHaveLength(1);
    expect(errorEvents[0].error.errorMessage).toBe(
      '[router] routing failed: no eligible candidates for group "standard" — every model is on cooldown, blocked, or unconfigured'
    );
    // The log line names the decision (routing stopped) — pinned per owner
    // decision 2, not treated as free log text.
    expect(errorLog).toHaveBeenCalledWith(
      '[router] routing stopped: no eligible candidates for group "standard" — every model is on cooldown, blocked, or unconfigured'
    );
  });

  it('names the label when no group is set', async () => {
    const w = walkStubWorld({});
    const { events } = await w.run([], undefined, { label: 'usage-estimate' });

    const errorEvents = events.filter((e: any) => e.type === 'error');
    expect(errorEvents).toHaveLength(1);
    expect(errorEvents[0].error.errorMessage).toBe(
      '[router] routing failed: no eligible candidates for label "usage-estimate" — every model is on cooldown, blocked, or unconfigured'
    );
  });

  it('falls back to "this request" without group or label', async () => {
    const w = walkStubWorld({});
    const { events } = await w.run([], undefined, {});

    const errorEvents = events.filter((e: any) => e.type === 'error');
    expect(errorEvents).toHaveLength(1);
    expect(errorEvents[0].error.errorMessage).toBe(
      '[router] routing failed: no eligible candidates for this request — every model is on cooldown, blocked, or unconfigured'
    );
  });
});

// The visible text of the terminal error is what the user reads in the chat:
// it must carry the router prefix and the reason. The existing assertions
// only see the error event's diagnostics, so the literal in
// stream-orchestrator.ts L1177 (id 2632) survived them.
describe('walkCandidates empty-list narration in the visible text (2632)', () => {
  it('shows "[router] Routing failed:" followed by the reason', async () => {
    const w = walkStubWorld({});
    const { events } = await w.run([]);
    const err = events.find((e: any) => e.type === 'error') as any;
    expect(err.error.content[0].text).toContain('[router] Routing failed: no eligible candidates');
  });
});
