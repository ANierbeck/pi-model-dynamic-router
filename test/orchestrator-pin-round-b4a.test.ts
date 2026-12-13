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
//
// Follow-up round (the walk-main-loop rows PR #241 left OPEN; same report-id
// convention). Pinned here:
//   #2684 a breaker-skipped candidate is noted via noteBreakerSkip
//   #2715/#2717 a thrown open feeds the provider breaker with the
//         'provider_error' reason and narrates "looks wedged" only when the
//         seam says the breaker newly opened
//   #2725 a candidate whose open yields nothing is abandoned (signal aborted)
//   #2767 the 429-body log line is written even without a detail
//   #2770 a rate-limited candidate is named in the aggregate error
//   #2781/#2855/#2933/#2952/#2989 the "trying <next>" suffix is empty for
//         the last candidate (daily cap, plain rate limit, truncation, paid
//         stall, soft provider error)
//   #2804/#2808/#2810/#2847 the bounded wait-for-reset: `<=` boundary,
//         seconds rounding, routerLog line, retry stream time
//   #2888/#2890/#2891/#2892 the try-larger overflow cascade: failure record
//         and the label of the recursive walk
//   #2914/#2916/#2921/#2930 repetition_loop and truncated_length narration
//         (incl. the no-detail "loop detected" wording) and failure records
//
// Not pinned (equivalent):
//   - #2763 (`String(result.detail ?? '')` -> 'Stryker was here!'):
//     isFreeTierDailyCapText only looks for the substring
//     'free-models-per-day', which neither '' nor the replacement contains.
//   - #2796 (`waitMaxMs > 0` -> true): at waitMaxMs 0 the later conjuncts
//     `resetInMs > 0 && resetInMs <= waitMaxMs` are unsatisfiable, so the
//     mutated first conjunct cannot change the outcome (same reduction as
//     #2797 above).

import { describe, it, expect, vi, afterEach } from 'vitest';

import { walkStubWorld } from './helpers/walk-stub-ctx.ts';
import { routerLog } from '../src/logger.ts';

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

/** Full JSON of the terminal error event(s) — the aggregate failure block. */
function errorText(events: unknown[]): string {
  return JSON.stringify(events.filter((e: any) => e.type === 'error'));
}

describe('walk start: skips and failed opens', () => {
  it('notes a breaker-skipped candidate (#2684)', async () => {
    const w = walkStubWorld({ breakerOpen: ['wp/x-1'] });
    await w.run(['wp/x-1', 'c/two']);
    expect(w.ctx.noteBreakerSkip).toHaveBeenCalledWith('wp/x-1');
  });

  it('feeds a thrown open to the breaker as provider_error and stays quiet when it did not open (#2715, #2717)', async () => {
    const w = walkStubWorld({
      ctxOverrides: {
        tryStream: vi.fn(async (ref: string) => {
          if (ref === 'a/one') throw new Error('Connection error');
          return { stream: (async function* () {})() };
        }),
        observeProviderFailure: vi.fn(() => false),
      },
    });
    const { text } = await w.run(['a/one', 'c/two']);
    expect(w.ctx.observeProviderFailure).toHaveBeenCalledWith(
      'a/one',
      'provider_error',
      'Connection error'
    );
    expect(text).not.toContain('looks wedged');
  });

  it('abandons the attempt of a candidate whose open yields nothing (#2725)', async () => {
    const signals: AbortSignal[] = [];
    const w = walkStubWorld({
      ctxOverrides: {
        tryStream: vi.fn(async (ref: string, _c: unknown, options: any) => {
          if (ref === 'a/one') {
            signals.push(options.signal);
            return null;
          }
          return { stream: (async function* () {})() };
        }),
      },
    });
    await w.run(['a/one', 'c/two']);
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(true);
  });
});

describe('walk: rate limit without a detail', () => {
  it('writes the 429-body log line even when there is no body (#2767)', async () => {
    vi.mocked(routerLog).mockClear();
    const w = walkStubWorld({
      results: { '*': { ok: false, reason: 'rate_limit_exceeded' } },
    });
    await w.run(['a/one']);
    expect(routerLog).toHaveBeenCalledWith('[router] a/one 429 body: ');
  });

  it('names the rate-limited candidate in the aggregate error (#2770)', async () => {
    const w = walkStubWorld({
      results: { '*': { ok: false, reason: 'rate_limit_exceeded' } },
    });
    const { events } = await w.run(['a/one']);
    expect(errorText(events)).toContain('a/one: rate_limit_exceeded');
  });
});

describe('walk: the last candidate has no "trying" suffix', () => {
  it('daily cap (#2781)', async () => {
    const w = walkStubWorld({
      results: {
        '*': { ok: false, reason: 'rate_limit_exceeded', detail: 'free-models-per-day exhausted' },
      },
    });
    const { text } = await w.run(['a/one']);
    expect(text).toContain('free-tier daily request cap reached (all :free models)\n\n');
  });

  it('plain rate limit (#2855)', async () => {
    const w = walkStubWorld({
      results: {
        '*': { ok: false, reason: 'rate_limit_exceeded', resetAtMs: Date.now() + 3_600_000 },
      },
    });
    const { text } = await w.run(['a/one']);
    expect(text).toContain('a/one — rate limit/spend limit reached\n\n');
  });

  it('truncated_length (#2933)', async () => {
    const w = walkStubWorld({ results: { '*': { ok: false, reason: 'truncated_length' } } });
    const { text } = await w.run(['a/one']);
    expect(text).toContain('a/one — output truncated at max tokens (task incomplete)\n\n');
  });

  it('paid stall (#2952)', async () => {
    const w = walkStubWorld({ results: { '*': { ok: false, reason: 'stall_timeout' } } });
    const { text } = await w.run(['prov/paid']);
    expect(text).toContain('prov/paid — stream stalled (likely rate limit)\n\n');
  });

  it('soft provider error without a detail (#2989)', async () => {
    const w = walkStubWorld({ results: { '*': { ok: false, reason: 'provider_error' } } });
    const { text } = await w.run(['a/one']);
    expect(text).toContain('a/one — provider error\n\n');
  });
});

describe('walk: bounded wait-for-reset', () => {
  afterEach(() => vi.useRealTimers());

  it('does not wait when the wait budget is zero', async () => {
    // A pinned clock keeps the announced reset in the future however long
    // the setup takes, so only the zero budget can prevent the wait.
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = Date.now();
    vi.setSystemTime(now);
    const w = walkStubWorld({
      results: {
        'a/one': { ok: false, reason: 'rate_limit_exceeded', resetAtMs: now + 10 },
        'c/two': { ok: true },
      },
      ctxOverrides: { getRateLimitWaitMaxMs: () => 0 },
    });
    const { text } = await w.run(['a/one', 'c/two']);
    expect(text).not.toContain('then retrying');
    expect(w.attempts.map((a) => a.ref)).toEqual(['a/one', 'c/two']);
  }, 10_000);

  it('waits for a reset exactly at the budget, rounds the seconds up and books the retry time (#2804, #2808, #2810, #2847)', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout'] });
    const now = Date.now();
    vi.setSystemTime(now);
    vi.mocked(routerLog).mockClear();
    let n = 0;
    const w = walkStubWorld({
      consume: () => {
        n += 1;
        return n === 1
          ? { ok: false, reason: 'rate_limit_exceeded', resetAtMs: now + 4500 }
          : { ok: true };
      },
      ctxOverrides: { getRateLimitWaitMaxMs: () => 4500 },
    });
    let settled = false;
    const run = w.run(['a/one', 'c/two']).finally(() => {
      settled = true;
    });
    // The announced wait is 4.5 s + 2 s grace: the walk must still be
    // waiting just before that, and finish once it elapsed.
    await vi.advanceTimersByTimeAsync(6_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(4_000);
    const { text } = await run;

    // 4500 ms == budget: the wait happens (`<=`), 4.5 s render as 5 s.
    expect(text).toContain('a/one — rate limited — waiting 5s, then retrying…');
    expect(routerLog).toHaveBeenCalledWith(
      '[router] a/one rate-limited with known near reset — waiting 5s, then retrying the same model (rate_limit_wait_max_ms=4500)'
    );
    expect(w.attempts.map((a) => a.ref)).toEqual(['a/one', 'a/one']);
    // The retried stream's duration is a duration, not a timestamp sum: one
    // sample for the retry and one for the first attempt must exist.
    expect(w.ctx.addTurnStreamMs).toHaveBeenCalledTimes(2);
    for (const [ms] of w.ctx.addTurnStreamMs.mock.calls) expect(ms).toBeLessThan(60_000);
  }, 10_000);
});

describe('walk: context overflow with larger candidates', () => {
  function overflowWorld() {
    return walkStubWorld({
      results: {
        'a/one': { ok: false, reason: 'context_overflow', detail: 'too big' },
        'c/two': { ok: true },
      },
    });
  }

  it('records the overflow through the seam before it tries larger models (#2888)', async () => {
    const w = overflowWorld();
    await w.run(['a/one', 'c/two']);
    expect(w.ctx.recordStreamFailure).toHaveBeenCalledWith(
      'a/one',
      'context_overflow',
      undefined,
      'too big'
    );
  });

  it('labels the recursive walk with the caller label (#2890)', async () => {
    const w = overflowWorld();
    const { text } = await w.run(['a/one', 'c/two'], undefined, {
      label: 'grp',
      groupName: 'standard',
    });
    expect(text).toContain('> [router] grp (context overflow → trying larger) · c/two');
  });

  it('labels the recursive walk with the group name when there is no label (#2891, #2892)', async () => {
    const w = overflowWorld();
    const { text } = await w.run(['a/one', 'c/two'], undefined, { groupName: 'standard' });
    expect(text).toContain('> [router] standard (context overflow → trying larger) · c/two');
  });
});

describe('walk: repetition loop and truncation', () => {
  it('records a repetition loop and narrates it with its detail and the next ref (#2914, #2916, #2921)', async () => {
    const w = walkStubWorld({
      results: {
        'a/one': { ok: false, reason: 'repetition_loop', detail: 'abab' },
        'c/two': { ok: true },
      },
    });
    const { text } = await w.run(['a/one', 'c/two']);
    expect(w.ctx.recordStreamFailure).toHaveBeenCalledWith(
      'a/one',
      'repetition_loop',
      undefined,
      'abab'
    );
    expect(text).toContain('a/one — stuck in a repetition loop (abab), trying c/two …');
  });

  it('narrates a repetition loop without a detail as "loop detected" (#2921)', async () => {
    const w = walkStubWorld({ results: { '*': { ok: false, reason: 'repetition_loop' } } });
    const { text } = await w.run(['a/one']);
    expect(text).toContain('a/one — stuck in a repetition loop (loop detected)\n\n');
  });

  it('records a truncation under its own reason (#2930)', async () => {
    const w = walkStubWorld({
      results: { 'a/one': { ok: false, reason: 'truncated_length' }, 'c/two': { ok: true } },
    });
    await w.run(['a/one', 'c/two']);
    expect(w.ctx.recordStreamFailure).toHaveBeenCalledWith('a/one', 'truncated_length');
  });
});
