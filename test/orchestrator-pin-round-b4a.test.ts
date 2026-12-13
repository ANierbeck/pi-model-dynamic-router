// test/orchestrator-pin-round-b4a.test.ts — walk-main-loop batch of
// docs/plans/2026-11-24-orchestrator-pin-round.md: the OPEN rows of the N12
// ledger for the walkCandidates main loop (ids of the 2026-12-11 nightly,
// run 48859186459). Kill evidence per pin is in docs/mutation-triage.md.
//
// Mutant numbers (#NNNN) in this file are 2026-12-11 nightly REPORT ids, not the
// ledger's `id` column (see docs/mutation-triage.md, "Correction").
//
//   #2801 the wait-for-reset boundary: a reset announced for exactly NOW is
//         not waited for — the wait needs a strictly positive remaining time
//   #2842 a post-wait retry that still fails names its reason in the
//         aggregate ("still failing after wait: <reason>")
//   #2899 the terminal context overflow records its failure through the
//         seam with the reason 'context_overflow'
//   #2934 a provider_error that reached the paid-cloud rate-limit branch is
//         never breaker evidence (the !== 'provider_error' guard)
//   #2898 a repetition_loop without a detail aggregates the generic
//         "stuck repeating output" wording
//   #2841 the rate-limit cascade narration names the next attemptable ref
//         (", trying <ref> …")
//
// Not re-pinned here: #2704 and #2784 are killed by
// test/orchestrator-walk-pins.test.ts (the false-kills round), and #2797
// (waitMaxMs > 0 → waitMaxMs >= 0) is equivalent — when waitMaxMs is 0 the
// later conjunct (resetInMs > 0 && resetInMs <= waitMaxMs) is unsatisfiable,
// so the mutated first conjunct cannot change the outcome for any input.

import { describe, it, expect, vi, afterEach } from 'vitest';

import { walkStubWorld } from './helpers/walk-stub-ctx.ts';

vi.mock('../src/logger.ts', async (orig) => {
  const actual = await orig<typeof import('../src/logger.ts')>();
  return {
    ...actual,
    debugLog: vi.fn(),
    routerLog: vi.fn(),
    warnLog: vi.fn(),
    errorLog: vi.fn(),
  };
});

/** The aggregate failure text the walk's terminal error event carries. */
function aggregateErrorText(events: unknown[]): string {
  const err = events.find((e: any) => e.type === 'error') as any;
  return err?.error?.content?.[0]?.text ?? '';
}

describe('driveStream: bounded wait-for-reset boundary', () => {
  afterEach(() => vi.useRealTimers());

  it('does NOT wait for a reset announced for exactly now — the wait needs a positive remaining time (#2801)', async () => {
    // A fixed clock, so resetAtMs === Date.now() exactly at the guard.
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = Date.now();
    vi.setSystemTime(now);
    const w = walkStubWorld({
      results: {
        'a/one': { ok: false, reason: 'rate_limit_exceeded', resetAtMs: now },
        'c/two': { ok: true },
      },
      ctxOverrides: { getRateLimitWaitMaxMs: () => 60_000 },
    });
    const { text } = await w.run(['a/one', 'c/two']);

    // Zero remaining time means the limit has already cleared or never
    // applied: cascade to the next candidate, don't burn a 2s grace wait.
    expect(text).toContain('a/one — rate limit/spend limit reached');
    expect(text).not.toContain('then retrying');
    expect(w.attempts.map((a) => a.ref)).toEqual(['a/one', 'c/two']);
  }, 10_000);
});

describe('driveStream: post-wait retry that still fails', () => {
  it('names the still-failing reason in the aggregate error (#2842)', async () => {
    let attempt = 0;
    const w = walkStubWorld({
      consume: () => {
        attempt += 1;
        if (attempt === 1)
          return { ok: false, reason: 'rate_limit_exceeded', resetAtMs: Date.now() + 10 };
        return { ok: false, reason: 'provider_error', detail: 'upstream broke after the wait' };
      },
      ctxOverrides: { getRateLimitWaitMaxMs: () => 60_000 },
    });
    const { events } = await w.run(['a/one']);

    // The aggregate is what the user reads when the whole walk failed: the
    // post-wait retry outcome must name its reason, not an empty message.
    expect(aggregateErrorText(events)).toContain('still failing after wait: provider_error');
  }, 15_000);
});

describe('driveStream: terminal context overflow', () => {
  it('records its failure through the seam with the reason context_overflow (#2899)', async () => {
    const w = walkStubWorld({
      results: { '*': { ok: false, reason: 'context_overflow' } },
    });
    await w.run(['a/one']);

    // The recording seam feeds the cooldown and the session_errors ring
    // buffer; the reason must stay the overflow marker.
    expect(w.ctx.recordStreamFailure).toHaveBeenCalledWith(
      'a/one',
      'context_overflow',
      undefined,
      undefined
    );
  });
});

describe('driveStream: paid-cloud rate-limit branch', () => {
  it('never counts a provider_error as breaker evidence, even when it is 429-shaped (#2934)', async () => {
    const w = walkStubWorld({
      results: {
        'prov/paid': { ok: false, reason: 'provider_error', detail: 'HTTP 429 too many requests' },
        'c/two': { ok: true },
      },
      // Returns true, so a mutant that calls it would also narrate the
      // breaker — the assertion below must stay green on clean code.
      ctxOverrides: { observeProviderFailure: vi.fn(() => true) },
    });
    const { text } = await w.run(['prov/paid', 'c/two']);

    expect(w.ctx.observeProviderFailure).not.toHaveBeenCalled();
    expect(text).not.toContain('looks wedged');
  });
});

describe('driveStream: repetition loop without a detail', () => {
  it('aggregates the generic stuck-output wording (#2898)', async () => {
    const w = walkStubWorld({
      results: { '*': { ok: false, reason: 'repetition_loop' } },
    });
    const { events } = await w.run(['a/one']);

    expect(aggregateErrorText(events)).toContain('repetition_loop (stuck repeating output)');
  });
});

describe('driveStream: rate-limit cascade narration', () => {
  it('names the next attemptable ref in the "trying" suffix (#2841)', async () => {
    const w = walkStubWorld({
      results: {
        // Far reset: no wait, the plain cascade with its lookahead suffix.
        'a/one': { ok: false, reason: 'rate_limit_exceeded', resetAtMs: Date.now() + 3_600_000 },
        'c/two': { ok: true },
      },
    });
    const { text } = await w.run(['a/one', 'c/two']);

    expect(text).toContain('a/one — rate limit/spend limit reached');
    expect(text).toContain(', trying c/two …');
  });
});
