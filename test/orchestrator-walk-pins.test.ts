// test/orchestrator-walk-pins.test.ts — batches B (L380) and E of
// docs/plans/2026-12-12-orchestrator-false-kills.md.
//
// Walk-level seams of StreamOrchestrator.walkCandidates that were ledgered as
// killed only by test/release-rehearsal.test.ts (a build kill):
//
//   #2035 `if (groupName)` in recordServedRef — a walk without a group name
//         keeps the previous served group instead of overwriting it
//   #2704/#2706/#2709 the thrown-open catch: an Error's own message, the
//         honest stringify for everything else, the warn line only for
//         unexpected errors
//   #2775 `ctx.limitFreeDayCap?.(…)` — a context without the free-day-cap
//         hook still narrates the cap
//   #2784/#2786 the finite-check on `result.resetAtMs` — a reset time that is
//         not a number (a string from a provider adapter) must not start the
//         wait-for-reset path; the subtraction would coerce it

import { describe, it, expect, vi, afterEach } from 'vitest';
import { walkStubWorld } from './helpers/walk-stub-ctx.ts';
import { routerLog, warnLog } from '../src/logger.ts';

vi.mock('../src/logger.ts', async (orig) => {
  const actual = await orig<typeof import('../src/logger.ts')>();
  return { ...actual, debugLog: vi.fn(), routerLog: vi.fn(), warnLog: vi.fn(), errorLog: vi.fn() };
});

describe('recordServedRef keeps the served group of a walk that has no group name', () => {
  it('a walk without a group name does not erase the previous activeGroup', async () => {
    const world = walkStubWorld({ ctxOverrides: { activeGroup: 'planning' } });
    await world.run(['prov/a'], undefined, { label: 'direct pin' });
    expect(world.ctx.activeGroup).toBe('planning');
  });

  it('a walk with a group name records it', async () => {
    const world = walkStubWorld({ ctxOverrides: { activeGroup: 'planning' } });
    await world.run(['prov/a'], undefined, { groupName: 'standard' });
    expect(world.ctx.activeGroup).toBe('standard');
  });
});

describe('a stream OPEN that throws: how the failure is worded and warned', () => {
  async function openThrows(thrown: unknown) {
    const world = walkStubWorld({
      ctxOverrides: {
        tryStream: vi.fn(async () => {
          throw thrown;
        }),
      },
    });
    await world.run(['prov/a']);
    return world;
  }
  const detailOf = (world: Awaited<ReturnType<typeof openThrows>>): unknown =>
    world.ctx.recordStreamFailure.mock.calls[0]?.[3];

  it('an Error with a message records that message', async () => {
    expect(detailOf(await openThrows(new Error('socket closed')))).toBe('socket closed');
  });

  it('an Error with an empty message records name and message, not an empty string', async () => {
    expect(detailOf(await openThrows(new Error('')))).toBe('Error: ');
  });

  it('a thrown string records the string itself, not undefined', async () => {
    expect(detailOf(await openThrows('plain string failure'))).toBe('plain string failure');
  });

  it('a thrown plain object records its JSON, not "undefined"', async () => {
    expect(detailOf(await openThrows({ code: 'E_X' }))).toBe('{"code":"E_X"}');
  });

  it('an unexpected open failure is warned about, naming the ref and the text', async () => {
    vi.mocked(warnLog).mockClear();
    await openThrows(new Error('weird failure'));
    expect(warnLog).toHaveBeenCalledWith('[router] Skipping prov/a: weird failure');
  });

  it('an expected transient failure (rate-limit text) is not warned about', async () => {
    vi.mocked(warnLog).mockClear();
    await openThrows(new Error('429 rate limit exceeded'));
    expect(warnLog).not.toHaveBeenCalled();
  });
});

describe('the OpenRouter free-tier daily cap', () => {
  it('is narrated even when the context has no limitFreeDayCap hook', async () => {
    vi.mocked(routerLog).mockClear();
    const world = walkStubWorld({
      results: {
        '*': { ok: false, reason: 'rate_limit_exceeded', detail: 'free-models-per-day exhausted' },
      },
      ctxOverrides: { limitFreeDayCap: undefined },
    });
    const { text } = await world.run(['prov/a:free']);
    expect(text).toContain('free-tier daily request cap reached');
    // The whole log line: it names the decision (an account-wide cap, not a
    // per-model backoff), so its wording is pinned, not only the count.
    expect(routerLog).toHaveBeenCalledWith(
      expect.stringMatching(
        /^\[router\] prov\/a:free — OpenRouter free-tier daily cap \(account-wide\): 0 :free model\(s\) limited until \d{4}-/
      )
    );
  });
});

describe('the wait-for-reset path only trusts a numeric reset time', () => {
  afterEach(() => vi.useRealTimers());

  it('a reset time that is a numeric string is not waited for', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const world = walkStubWorld({
      results: {
        '*': {
          ok: false,
          reason: 'rate_limit_exceeded',
          // wrong-typed on purpose: `"…" - Date.now()` would coerce to ~1000
          resetAtMs: String(Date.now() + 1_000) as unknown as number,
        },
      },
      ctxOverrides: { getRateLimitWaitMaxMs: () => 5_000 },
    });
    const run = world.run(['prov/a']);
    // Covers a 3 s wait-and-retry (reset + 2 s) of a mutant and the harness's
    // own 500 ms drain race, with room to spare.
    await vi.advanceTimersByTimeAsync(10_000);
    await run;
    expect(world.attempts.map((a) => a.ref)).toEqual(['prov/a']);
  });
});
