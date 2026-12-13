// test/orchestrator-pin-round-b5.test.ts — batch 5 of
// docs/plans/2026-11-24-orchestrator-pin-round.md: the breaker probe region of
// src/stream-orchestrator.ts (the all-behind-breaker dead-end, ~L1716-1800).
//
// Mutant numbers (#NNNN) in this file are 2026-12-11 nightly REPORT ids, not the
// ledger's `id` column (see docs/mutation-triage.md, "Correction").
//
// Pinned here (the pieces test/orchestrator-probe-collapse-pins.test.ts does
// not reach):
//   - the routerLog dead-end line names the forced probe and reports a sane
//     seconds-to-expiry (#3097, #3098)
//   - the probe's self-poisoning wait-guard never waits when waiting is
//     disabled (#3104, #3105, #3107), never waits out a cooldown farther away
//     than the wait cap (#3113), and still waits at the exact cap boundary
//     (#3111)
//
// Ruled EQUIVALENT earlier (ledger rows #3071-#3073): nightly #3084/#3085/#3086,
// the breaker pick's `st.open`/`st.until !== undefined` operands — breakerState()
// defines `until` only while `open` is true (src/provider-breaker.ts), so a
// relaxed guard makes a closed breaker compare `undefined < soonestUntil`,
// which is false: the pick never changes.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { routerLog } from '../src/logger.ts';
import { walkStubWorld, type WalkStubConfig } from './helpers/walk-stub-ctx.ts';

vi.mock('../src/logger.ts', async (orig) => {
  const actual = await orig<typeof import('../src/logger.ts')>();
  return { ...actual, debugLog: vi.fn(), routerLog: vi.fn(), warnLog: vi.fn(), errorLog: vi.fn() };
});

beforeEach(() => vi.mocked(routerLog).mockClear());
afterEach(() => vi.useRealTimers());

/** The text of the terminal error event the walk ends with. */
function aggregateErrorText(events: unknown[]): string {
  const err = events.find((e: any) => e.type === 'error') as any;
  return err?.error?.content?.[0]?.text ?? '';
}

/** A cache breaker entry that stays open for `ms` from now. */
function openFor(ms: number) {
  return { evidence: {}, open_until: Date.now() + ms, trip_count: 1 };
}

/**
 * A walk whose every candidate sits behind an open breaker, so it ends in the
 * forced half-open probe. `limitSecs` is what the probe reads as the probe
 * ref's rate-limit cooldown.
 */
function probeWorld(config: WalkStubConfig & { limitSecs?: number } = {}) {
  const candidates = ['wp/x-1', 'wq/y-1'];
  const opened: string[] = [];
  const { limitSecs, ...rest } = config;
  const world = walkStubWorld({
    ...rest,
    breakerOpen: candidates,
    ctxOverrides: {
      cache: { provider_breaker: { wp: openFor(60_000), wq: openFor(30_000) } },
      router: { setCurModel: vi.fn(), limitSecs: () => limitSecs ?? 0 },
      tryStream: vi.fn(async (ref: string) => {
        opened.push(ref);
        return { stream: (async function* () {})() };
      }),
      ...(rest.ctxOverrides ?? {}),
    },
  });
  return { world, opened, candidates };
}

describe('the breaker dead-end routerLog line', () => {
  it('names the forced probe and reports a sane seconds-to-expiry', async () => {
    const { world, candidates } = probeWorld();
    await world.run(candidates);
    const msg = vi
      .mocked(routerLog)
      .mock.calls.map((c) => String(c[0]))
      .find((s) => s.includes('Breaker dead-end'));
    expect(msg).toBeDefined();
    // The line names the forced probe (the soonest-expiring breaker's candidate).
    expect(msg).toContain('Forced half-open probe of wq/y-1');
    const secs = msg ? /breaker expires in (\d+)s/.exec(msg) : null;
    expect(secs).not.toBeNull();
    // wq's breaker is the soonest: 30 s from the world's creation, minus
    // whatever drift the run added — never a wild magnitude.
    expect(Number(secs?.[1])).toBeGreaterThanOrEqual(1);
    expect(Number(secs?.[1])).toBeLessThanOrEqual(60);
  });
});

describe("the probe's self-poisoning wait-guard", () => {
  it('never waits when waiting is disabled, even for a limited probe ref', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const { world, opened, candidates } = probeWorld({
      ctxOverrides: {
        isLimited: (ref: string) => ref === 'wq/y-1',
        getRateLimitWaitMaxMs: () => 0,
      },
      limitSecs: 0,
    });
    const run = world.run(candidates);
    await vi.advanceTimersByTimeAsync(10_000);
    const { text } = await run;
    expect(text).not.toContain('Waiting');
    expect(opened).toEqual(['wq/y-1']);
  });

  it('does not wait out a cooldown that is farther away than the wait cap', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const { world, opened, candidates } = probeWorld({
      ctxOverrides: {
        isLimited: (ref: string) => ref === 'wq/y-1',
        getRateLimitWaitMaxMs: () => 1_000,
      },
      limitSecs: 4,
    });
    const run = world.run(candidates);
    await vi.advanceTimersByTimeAsync(10_000);
    const { text } = await run;
    expect(text).not.toContain('Waiting');
    expect(opened).toEqual(['wq/y-1']);
  });

  it('waits when the cooldown lands exactly on the wait cap', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const { world, opened, candidates } = probeWorld({
      ctxOverrides: {
        isLimited: (ref: string) => ref === 'wq/y-1',
        getRateLimitWaitMaxMs: () => 1_000,
      },
      limitSecs: 1,
    });
    const run = world.run(candidates);
    await vi.advanceTimersByTimeAsync(10_000);
    const { text } = await run;
    expect(text).toContain("Waiting 1s for wq/y-1's cooldown, then probing");
    expect(opened).toEqual(['wq/y-1']);
  });

  it('waits probeSecs * 1000 + 2000 ms before it opens the probe, not a moment less', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const { world, opened, candidates } = probeWorld({
      ctxOverrides: {
        isLimited: (ref: string) => ref === 'wq/y-1',
        getRateLimitWaitMaxMs: () => 1_000,
      },
      limitSecs: 1,
    });
    const run = world.run(candidates);
    // 1 s of cooldown + the 2 s safety margin = 3 s: nothing opens before it.
    await vi.advanceTimersByTimeAsync(2_999);
    expect(opened).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(opened).toEqual(['wq/y-1']);
    await vi.advanceTimersByTimeAsync(1_000); // drains the harness's own 500 ms settle timer
    await run;
  });
});

describe('a forced probe whose open throws', () => {
  it('labels the failure as the probe attempt and books it as a provider_error', async () => {
    const { world, candidates } = probeWorld({
      ctxOverrides: {
        tryStream: vi.fn(async () => {
          throw new Error('open refused');
        }),
      },
    });
    const { events } = await world.run(candidates);
    expect(aggregateErrorText(events)).toContain(
      'probing wedged provider (forced half-open probe): open refused'
    );
    expect(world.ctx.recordStreamFailure).toHaveBeenCalledWith(
      'wq/y-1',
      'provider_error',
      undefined,
      'open refused'
    );
    expect(world.ctx.observeProviderFailure).toHaveBeenCalledWith(
      'wq/y-1',
      'provider_error',
      'open refused'
    );
  });
});
