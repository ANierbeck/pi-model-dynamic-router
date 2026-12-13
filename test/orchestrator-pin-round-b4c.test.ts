// test/orchestrator-pin-round-b4c.test.ts — residual pins for the OPEN rows
// of the N12 ledger (src/stream-orchestrator.ts, nightly 2026-12-11 run
// 48859186459) that the b4a/b4b batch files do not reach. Plan:
// docs/plans/2026-11-24-orchestrator-pin-round.md. Kill evidence per pin is
// recorded in docs/mutation-triage.md.
//
// Mutant numbers (#NNNN) in this file are 2026-12-11 nightly REPORT ids, not the
// ledger's `id` column (see docs/mutation-triage.md, "Correction").
//
//   #2732 a successful walk records the served ref via ctx.recordOk — the
//         mutant drops the call, so the spy is never called
//   #2957 the paid-cloud rate-limit branch labels a stall_timeout as
//         "stream stalled (likely rate limit)"
//   #2982 the soft-failure branch labels a stall_timeout as
//         "stream stalled mid-response"
//   #2977 the soft-failure branch labels an empty_timeout as
//         "no response within timeout"
//   #3002 any other soft-failure reason falls back to "empty response from model"
//
// #2797 (waitMaxMs > 0 -> waitMaxMs >= 0) is equivalent and therefore not
// pinned: with waitMaxMs === 0 the later conjunct
// (resetInMs > 0 && resetInMs <= waitMaxMs) is unsatisfiable for every input,
// so the mutated first conjunct cannot change the outcome.

import { describe, it, expect, vi } from 'vitest';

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

describe('driveStream: success bookkeeping', () => {
  it('records the served ref as OK on a successful walk (#2732)', async () => {
    const w = walkStubWorld({ results: { 'a/one': { ok: true } } });
    await w.run(['a/one']);
    expect(w.ctx.recordOk).toHaveBeenCalledWith('a/one');
  });
});

describe('driveStream: paid-cloud rate-limit narration', () => {
  it('labels a paid stall_timeout as "stream stalled (likely rate limit)" (#2957)', async () => {
    const w = walkStubWorld({
      results: {
        'prov/paid': { ok: false, reason: 'stall_timeout' },
        'c/two': { ok: true },
      },
    });
    const { text } = await w.run(['prov/paid', 'c/two']);
    expect(text).toContain('> [router] prov/paid — stream stalled (likely rate limit)');
  });
});

describe('driveStream: soft-failure narration', () => {
  it('labels a soft stall_timeout as "stream stalled mid-response" (#2982)', async () => {
    // A :free ref is never paid-cloud-rate-limit-shaped (the seam returns false
    // for it), so the walk takes the soft-failure branch. An ollama/ ref would
    // also be soft, but the walk's local-availability guard probes the real
    // daemon for ollama/* candidates - environment-dependent in CI.
    const w = walkStubWorld({
      results: {
        'prov/free:free': { ok: false, reason: 'stall_timeout' },
        'c/two': { ok: true },
      },
    });
    const { text } = await w.run(['prov/free:free', 'c/two']);
    expect(text).toContain('> [router] prov/free:free — stream stalled mid-response');
  });

  it('labels a soft empty_timeout as "no response within timeout" (#2977)', async () => {
    const w = walkStubWorld({
      results: {
        'prov/free:free': { ok: false, reason: 'empty_timeout' },
        'c/two': { ok: true },
      },
    });
    const { text } = await w.run(['prov/free:free', 'c/two']);
    expect(text).toContain('> [router] prov/free:free — no response within timeout');
  });

  it('labels any other soft failure reason as "empty response from model" (#3002)', async () => {
    const w = walkStubWorld({
      results: {
        'prov/free:free': { ok: false, reason: 'empty_response' },
        'c/two': { ok: true },
      },
    });
    const { text } = await w.run(['prov/free:free', 'c/two']);
    expect(text).toContain('> [router] prov/free:free — empty response from model');
  });
});
