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
});
