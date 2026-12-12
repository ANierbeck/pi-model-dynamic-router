// test/orchestrator-probe-collapse-pins.test.ts — batches F and G of
// docs/plans/2026-12-12-orchestrator-false-kills.md.
//
// The forced half-open breaker probe and the total cooldown collapse are the
// walk's last-resort attempts. Their result handling (success, abort,
// provider-error evidence, context overflow, hard-limit narration, abandon of
// the per-attempt signal) was ledgered as killed only by
// test/release-rehearsal.test.ts, i.e. by a build error. These pins drive the
// real walk through a stub context and read each decision off the context
// seams (observeFailure, recordOk, recordStreamFailure, the attempt signals)
// and the narration.
//
// Not pinned, ruled EQUIVALENT in docs/mutation-triage.md: the breaker pick's
// `st.open && st.until !== undefined` (an `undefined` expiry never compares
// below the running minimum) and the `allFailed && groupName` fallback gate
// (every loop iteration that does not return pushes an error, so allFailed is
// true at that point; getFallbackGroup(undefined) is null). The silent-skip
// path broke that invariant until the PR #238 review; its pin is in
// test/thrown-stream-blocklist-seams.test.ts.

import { describe, it, expect, vi, afterEach } from 'vitest';
import { walkStubWorld, type WalkStubConfig } from './helpers/walk-stub-ctx.ts';

vi.mock('../src/logger.ts', async (orig) => {
  const actual = await orig<typeof import('../src/logger.ts')>();
  return { ...actual, debugLog: vi.fn(), routerLog: vi.fn(), warnLog: vi.fn(), errorLog: vi.fn() };
});

afterEach(() => vi.useRealTimers());

/** Everything in the world that has to differ from the default stub for a last-resort attempt. */
function lastResort(
  config: WalkStubConfig & {
    /** Result of the single last-resort stream. */
    result?: unknown;
    /** What the last-resort tryStream does: a stream (default), null, or a throw. */
    open?: 'stream' | 'null';
    limitSecs?: number;
  }
) {
  const signals: AbortSignal[] = [];
  const opened: string[] = [];
  const { result, open, limitSecs, ...rest } = config;
  const world = walkStubWorld({
    ...rest,
    results: { '*': result ?? { ok: true } },
    ctxOverrides: {
      router: { setCurModel: vi.fn(), limitSecs: () => limitSecs ?? 0 },
      tryStream: vi.fn(async (ref: string, _context: unknown, options: any) => {
        opened.push(ref);
        signals.push(options.signal);
        return open === 'null' ? null : { stream: (async function* () {})() };
      }),
      ...(rest.ctxOverrides ?? {}),
    },
  });
  return { world, signals, opened };
}

const OPEN_FOR = (
  ms: number
): {
  evidence: Record<string, never>;
  open_until: number;
  trip_count: number;
} => ({
  evidence: {},
  open_until: Date.now() + ms,
  trip_count: 1,
});

/** Every candidate sits behind an open breaker: the walk ends in the forced probe. */
function probeWorld(
  config: Parameters<typeof lastResort>[0] = {},
  candidates = ['wp/x-1', 'wq/y-1']
) {
  const w = lastResort({
    breakerOpen: candidates,
    ...config,
    ctxOverrides: {
      cache: { provider_breaker: { wp: OPEN_FOR(60_000), wq: OPEN_FOR(30_000) } },
      ...(config.ctxOverrides ?? {}),
    },
  });
  return { ...w, candidates };
}

describe('forced half-open breaker probe', () => {
  it('probes the candidate of the breaker that expires first', async () => {
    const { world, opened, candidates } = probeWorld();
    const { text } = await world.run(candidates);
    expect(opened).toEqual(['wq/y-1']);
    expect(text).toContain('probing wedged provider wq via wq/y-1');
  });

  it('with no breaker state behind the open flags there is no probe, only the plain aggregate', async () => {
    const { world, opened } = probeWorld({ ctxOverrides: { cache: {} } });
    const { events } = await world.run(['wp/x-1', 'wq/y-1']);
    expect(opened).toEqual([]);
    const err = JSON.stringify(events.filter((e: any) => e.type === 'error'));
    expect(err).toContain('candidate(s) failed');
    expect(err).not.toContain('Routing failed');
  });

  it('waits out a near cooldown of the probe ref before probing, and says so', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const { world, opened, candidates } = probeWorld({
      ctxOverrides: {
        isLimited: (ref: string) => ref === 'wq/y-1',
        getRateLimitWaitMaxMs: () => 5_000,
      },
      limitSecs: 1,
    });
    const run = world.run(candidates);
    // Covers the 3 s wait (1 s cooldown + 2 s) and the harness's own 500 ms
    // drain race, with room to spare.
    await vi.advanceTimersByTimeAsync(10_000);
    const { text } = await run;
    expect(text).toContain("Waiting 1s for wq/y-1's cooldown, then probing");
    expect(opened).toEqual(['wq/y-1']);
  });

  it('a probe that opens nothing is abandoned and never consumed', async () => {
    const { world, signals, candidates } = probeWorld({ open: 'null' });
    const { events } = await world.run(candidates);
    expect(world.ctx.consumeWithDetection).not.toHaveBeenCalled();
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(true);
    // the failure is the plain aggregate, not a crash inside the probe
    expect(JSON.stringify(events)).not.toMatch(/Cannot read|undefined \(reading/);
  });

  it('a successful probe is booked as ok, keeps its signal live, and records no failure', async () => {
    const { world, signals, candidates } = probeWorld({ result: { ok: true } });
    await world.run(candidates);
    expect(world.ctx.recordOk).toHaveBeenCalledWith('wq/y-1');
    expect(world.ctx.recordStreamFailure).not.toHaveBeenCalled();
    expect(signals[0].aborted).toBe(false);
  });

  it('an aborted probe ends silently: no failure, no error event', async () => {
    const { world, candidates } = probeWorld({ result: { ok: false, reason: 'aborted' } });
    const { events } = await world.run(candidates);
    expect(world.ctx.recordStreamFailure).not.toHaveBeenCalled();
    expect(events.filter((e: any) => e.type === 'error')).toHaveLength(0);
  });

  it('a failed probe is abandoned, labelled as the probe, and its provider error is observed', async () => {
    const { world, signals, candidates } = probeWorld({
      result: { ok: false, reason: 'provider_error', detail: 'HTTP 503 upstream' },
    });
    const { events } = await world.run(candidates);
    expect(world.ctx.observeFailure).toHaveBeenCalledWith('wq/y-1', 'HTTP 503 upstream');
    expect(signals[0].aborted).toBe(true);
    expect(JSON.stringify(events.filter((e: any) => e.type === 'error'))).toContain(
      'probing wedged provider (forced half-open probe): provider_error'
    );
  });

  it('observes a failure only for a provider_error that has a detail', async () => {
    const noDetail = probeWorld({ result: { ok: false, reason: 'provider_error' } });
    await noDetail.world.run(noDetail.candidates);
    expect(noDetail.world.ctx.observeFailure).not.toHaveBeenCalled();

    const otherReason = probeWorld({
      result: { ok: false, reason: 'empty_response', detail: 'no content' },
    });
    await otherReason.world.run(otherReason.candidates);
    expect(otherReason.world.ctx.observeFailure).not.toHaveBeenCalled();
  });
});

/** Every candidate is in a rate-limit cooldown: the walk ends in the collapse retry. */
function collapseWorld(
  config: Parameters<typeof lastResort>[0] = {},
  candidates = ['wp/x-1', 'wq/y-1']
) {
  const w = lastResort({
    ...config,
    ctxOverrides: {
      isLimited: () => true,
      // the retry reads `hardLimited` off the seam's result
      recordStreamFailure: vi.fn(() => ({ hardLimited: false })),
      ...(config.ctxOverrides ?? {}),
    },
  });
  return { ...w, candidates };
}

describe('total cooldown collapse retry', () => {
  it('does nothing when no candidate has a finite cooldown to wait for', async () => {
    const { world, opened, candidates } = collapseWorld({ limitSecs: Number.POSITIVE_INFINITY });
    const { events } = await world.run(candidates);
    expect(opened).toEqual([]);
    expect(JSON.stringify(events.filter((e: any) => e.type === 'error'))).toContain(
      'candidate(s) failed'
    );
  });

  it('a retry that opens nothing is abandoned and never consumed', async () => {
    const { world, signals, candidates } = collapseWorld({ open: 'null' });
    await world.run(candidates);
    expect(world.ctx.consumeWithDetection).not.toHaveBeenCalled();
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(true);
  });

  it('a successful retry keeps its signal live', async () => {
    const { world, signals, candidates } = collapseWorld({ result: { ok: true } });
    await world.run(candidates);
    expect(world.ctx.recordOk).toHaveBeenCalledWith('wp/x-1');
    expect(signals[0].aborted).toBe(false);
  });

  it('an aborted retry ends silently: nothing recorded, no error event', async () => {
    const { world, candidates } = collapseWorld({ result: { ok: false, reason: 'aborted' } });
    const { events } = await world.run(candidates);
    expect(world.ctx.recordStreamFailure).not.toHaveBeenCalled();
    expect(events.filter((e: any) => e.type === 'error')).toHaveLength(0);
  });

  it('a failed retry is abandoned; a provider error with detail is observed', async () => {
    const { world, signals, candidates } = collapseWorld({
      result: { ok: false, reason: 'provider_error', detail: 'HTTP 503 upstream' },
    });
    await world.run(candidates);
    expect(world.ctx.observeFailure).toHaveBeenCalledWith('wp/x-1', 'HTTP 503 upstream');
    expect(signals[0].aborted).toBe(true);
  });

  it('observes a failure only for a provider_error that has a detail', async () => {
    const noDetail = collapseWorld({ result: { ok: false, reason: 'provider_error' } });
    await noDetail.world.run(noDetail.candidates);
    expect(noDetail.world.ctx.observeFailure).not.toHaveBeenCalled();

    const otherReason = collapseWorld({
      result: { ok: false, reason: 'empty_response', detail: 'no content' },
    });
    await otherReason.world.run(otherReason.candidates);
    expect(otherReason.world.ctx.observeFailure).not.toHaveBeenCalled();
  });

  it('a context overflow on the retry asks for compaction and records the overflow', async () => {
    const { world, candidates } = collapseWorld({
      result: { ok: false, reason: 'context_overflow', detail: 'too long' },
    });
    const { events } = await world.run(candidates);
    expect(world.ctx.recordStreamFailure).toHaveBeenCalledWith(
      'wp/x-1',
      'context_overflow',
      undefined,
      'too long'
    );
    expect(JSON.stringify(events.filter((e: any) => e.type === 'error'))).toContain(
      'rejected the prompt as too large'
    );
  });

  it('a hard-limited empty response is narrated as an empty response, not as a provider error', async () => {
    const { world, candidates } = collapseWorld({
      result: { ok: false, reason: 'empty_response' },
      ctxOverrides: { recordStreamFailure: vi.fn(() => ({ hardLimited: true })) },
    });
    const { text } = await world.run(candidates);
    expect(text).toContain('wp/x-1 — empty response (no content, no error reported)');
    expect(text).not.toContain('provider error');
  });

  it('a hard-limited provider error names its detail', async () => {
    const { world, candidates } = collapseWorld({
      result: { ok: false, reason: 'provider_error', detail: 'HTTP 503 upstream' },
      ctxOverrides: { recordStreamFailure: vi.fn(() => ({ hardLimited: true })) },
    });
    const { text } = await world.run(candidates);
    expect(text).toContain('provider error: HTTP 503 upstream (likely rate limit)');
  });

  it('a hard-limited provider error without a detail is narrated without a dangling colon', async () => {
    const { world, candidates } = collapseWorld({
      result: { ok: false, reason: 'provider_error' },
      ctxOverrides: { recordStreamFailure: vi.fn(() => ({ hardLimited: true })) },
    });
    const { text } = await world.run(candidates);
    expect(text).toContain('wp/x-1 — provider error (likely rate limit)');
  });
});
