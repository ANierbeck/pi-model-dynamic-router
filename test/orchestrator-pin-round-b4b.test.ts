// test/orchestrator-pin-round-b4b.test.ts — batch 4b of
// docs/plans/2026-11-24-orchestrator-pin-round.md: the upper walkmain
// region of src/stream-orchestrator.ts — the repetition_loop and
// truncated_length branches, the paid rate-limit branch, the soft-failure
// tail, the thrown-open catch and the finally block.
//
// Mutant numbers (#NNNN) in this file are 2026-12-11 nightly REPORT ids, not the
// ledger's `id` column (see docs/mutation-triage.md, "Correction").
//
// Pinned here (the open mutants of this region that survive the existing
// suite; every other mutant of the region is killed by an existing file —
// walk-narration-pins, drive-stream-cascade-pins, provider-breaker-
// orchestration, free-tier-daily-cap, consolidated-stream-error-pins,
// tool-markup-as-text, orchestrator-overflow-parse — verified by recheck):
//   - the repetition suffix is absent on the last candidate (#2917)
//   - the truncated branch: its trying-suffix (#2932) and its pushError
//     failure kind in the end-of-walk aggregate (#2928)
//   - the paid branch: the provider-error label and its detail (#2961,
//     #2963) and the aggregate's treated-as-rate-limit line (#2941)
//   - the soft tail: the empty_timeout label (#2976) and the bare
//     stream error without detail (#2989)
//   - the catch block: no trying-suffix on the last candidate
//     (ledger-only #3006); the finally block books a duration, not a
//     future timestamp (ledger-only #3011)
//
// Ruled EQUIVALENT (not pinned): #2964 — the provider-error label's
// no-detail fallback arm is unreachable, because a provider_error only
// reaches the paid branch when isPaidCloudRateLimitFailure matched 429/402
// or rate-limit wording in result.detail, so the detail is always truthy
// on that arm.

import { describe, it, expect, vi } from 'vitest';
import { walkStubWorld } from './helpers/walk-stub-ctx.ts';

// walkStubWorld's contract: the logger must stay mocked per test FILE.
vi.mock('../src/logger.ts', async (orig) => {
  const actual = await orig<typeof import('../src/logger.ts')>();
  return { ...actual, debugLog: vi.fn(), routerLog: vi.fn(), warnLog: vi.fn(), errorLog: vi.fn() };
});

describe('the repetition_loop branch of the walk', () => {
  it('a repetition loop on the last candidate narrates without a trying-suffix', async () => {
    const w = walkStubWorld({
      results: { '*': { ok: false, reason: 'repetition_loop', detail: 'echoed 12 lines' } },
    });
    const { text } = await w.run(['a/one']);

    expect(text).toContain('a/one — stuck in a repetition loop (echoed 12 lines)\n\n');
  });
});

describe('the truncated_length branch of the walk', () => {
  it('a truncated answer narrates the trying-suffix of the next candidate', async () => {
    const w = walkStubWorld({
      results: { 'a/one': { ok: false, reason: 'truncated_length' }, 'b/two': { ok: true } },
    });
    const { text } = await w.run(['a/one', 'b/two']);

    expect(text).toContain(
      'a/one — output truncated at max tokens (task incomplete), trying b/two …'
    );
  });

  it('a truncated answer keeps its failure kind in the end-of-walk aggregate', async () => {
    const w = walkStubWorld({
      results: { '*': { ok: false, reason: 'truncated_length' } },
    });
    const { events } = await w.run(['a/one', 'b/two']);

    const failure = events.find((e: any) => e.type === 'error') as any;
    const aggregate = (failure.error?.content ?? [])
      .map((c: any) => String(c?.text ?? ''))
      .join('');
    expect(aggregate).toContain(
      '• a/one: truncated_length (hit max output tokens — answer incomplete)'
    );
  });
});

describe('the paid rate-limit branch of the walk', () => {
  it('a paid provider error narrates the provider error with its detail', async () => {
    const w = walkStubWorld({
      results: {
        'paid/one': { ok: false, reason: 'provider_error', detail: '429 too many requests' },
        'paid/two': { ok: true },
      },
    });
    const { text } = await w.run(['paid/one', 'paid/two']);

    expect(text).toContain('paid/one — provider error: 429 too many requests (likely rate limit)');
  });

  it('a paid failure aggregates as treated as rate-limit', async () => {
    const w = walkStubWorld({
      results: { '*': { ok: false, reason: 'stall_timeout' } },
    });
    const { events } = await w.run(['paid/one']);

    const failure = events.find((e: any) => e.type === 'error') as any;
    const aggregate = (failure.error?.content ?? [])
      .map((c: any) => String(c?.text ?? ''))
      .join('');
    expect(aggregate).toContain('• paid/one: stall_timeout (treated as rate-limit)');
  });
});

describe('the soft-failure tail of the walk', () => {
  it('a soft empty timeout narrates its timeout label', async () => {
    const w = walkStubWorld({
      results: {
        'or/first:free': { ok: false, reason: 'empty_timeout' },
        'or/second:free': { ok: true },
      },
    });
    const { text } = await w.run(['or/first:free', 'or/second:free']);

    expect(text).toContain('or/first:free — no response within timeout');
  });

  it('a soft stream error without detail narrates the bare stream error', async () => {
    const w = walkStubWorld({
      results: { '*': { ok: false, reason: 'stream_threw' } },
    });
    const { text } = await w.run(['mistral/paid-model']);

    expect(text).toContain('mistral/paid-model — stream error\n\n');
  });
});

describe('the catch and finally of a walk attempt', () => {
  it('a thrown stream error on the last candidate narrates without a trying-suffix', async () => {
    const w = walkStubWorld({
      consume: () => {
        throw new Error('boom');
      },
    });
    const { text } = await w.run(['a/one']);

    expect(text).toContain('a/one — error: boom\n\n');
  });

  it('a finished attempt books its stream duration, not a future timestamp', async () => {
    const w = walkStubWorld({});
    await w.run(['a/one']);

    expect(w.ctx.addTurnStreamMs).toHaveBeenCalledTimes(1);
    const booked = w.ctx.addTurnStreamMs.mock.calls[0][0] as number;
    expect(booked).toBeGreaterThanOrEqual(0);
    expect(booked).toBeLessThan(60_000);
  });
});
