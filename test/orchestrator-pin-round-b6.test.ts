// test/orchestrator-pin-round-b6.test.ts — batch 6 of
// docs/plans/2026-11-24-orchestrator-pin-round.md: the forced half-open probe
// and the total cooldown collapse of src/stream-orchestrator.ts (the walk's
// last-resort tail), plus the routerLog line of narrateBreakerOpen (L221).
//
// Mutant numbers (#NNNN) in this file are 2026-12-11 nightly REPORT ids, not the
// ledger's `id` column (see docs/mutation-triage.md, "Correction").
//
// Pinned here (each listed mutant is killed by one of these tests):
//   - #2028 narrateBreakerOpen's routerLog line ("— skipping its models for
//     <cooldown>"): the user-visible pushRouterInfoLogged twin ALSO reaches
//     routerLog with the evidence phrase but the ". Skipping <provider>
//     models" wording, so the breaker-evidence pins in
//     test/orchestrator-pin-round-b1.test.ts cannot see this line.
//   - #3158 a probe whose consumeWithDetection throws is labelled as the
//     probe attempt in the aggregate error.
//   - #3171 the probe's finally releases the probe candidate's local slot.
//   - #3289/#3291 a hard-limited stall_timeout retry of the collapse is
//     narrated as "stream stalled (likely rate limit)".
//   - #3271 (ledger-only) a hard-limited rate_limit_exceeded retry is
//     narrated as "rate limit/spend limit reached".
//   - #3162 (ledger-only) a failed probe behind all-open breakers does not
//     fall into the cooldown collapse for a second retry.
//   - #3165 (ledger-only) the collapse fires only when EVERY failed candidate
//     is in cooldown, not when only some are.
//
// Follow-up round (the rows PR #241 left OPEN):
//   - #3154/#3155 a failed probe is recorded and fed to the breaker seam.
//   - #3159/#3161/#3163 a probe whose consume throws does the same.
//   - #3166/#3309 the probe's and the collapse retry's stream time is a
//     duration, not a timestamp sum.
//   - #3199/#3200 the collapse waits only for a positive budget that covers
//     the shortest cooldown; #3208/#3215 its two routerLog lines.
//   - #3258/#3259 a collapse retry that overflows raises the compaction
//     error with the detail, or with the token estimate when there is none.
//   - #3270 a collapse retry with a repetition loop is recorded.
//   - #3302-#3306/#3314 a collapse retry whose consume throws is recorded,
//     observed and aggregated; its local slot is released.
//   Not pinned: #3183 (`candidates.length > 0` -> true) and #3184 (-> `>= 0`)
//   are equivalent — allFailed already implies at least one candidate.

import { describe, it, expect, vi, afterEach } from 'vitest';
import { walkStubWorld } from './helpers/walk-stub-ctx.ts';
import { routerLog } from '../src/logger.ts';

vi.mock('../src/logger.ts', async (orig) => {
  const actual = await orig<typeof import('../src/logger.ts')>();
  return { ...actual, debugLog: vi.fn(), routerLog: vi.fn(), warnLog: vi.fn(), errorLog: vi.fn() };
});

/** Full JSON of the terminal error event(s) — the aggregate failure block. */
function errorText(events: unknown[]): string {
  return JSON.stringify(events.filter((e: any) => e.type === 'error'));
}

const OPEN_FOR = (
  ms: number
): { evidence: Record<string, never>; open_until: number; trip_count: number } => ({
  evidence: {},
  open_until: Date.now() + ms,
  trip_count: 1,
});

/** Every candidate sits behind an open breaker: the walk ends in the forced probe. */
function probeWorld(
  config: {
    result?: unknown;
    consume?: (ref: string) => unknown;
    isLimited?: (ref: string) => boolean;
    limitSecs?: number;
  } = {}
) {
  const opened: string[] = [];
  const world = walkStubWorld({
    breakerOpen: ['wp/x-1', 'wq/y-1'],
    ...(config.consume ? { consume: config.consume } : {}),
    results: { '*': config.result ?? { ok: false, reason: 'provider_error' } },
    ctxOverrides: {
      cache: { provider_breaker: { wp: OPEN_FOR(60_000), wq: OPEN_FOR(30_000) } },
      router: { setCurModel: vi.fn(), limitSecs: () => config.limitSecs ?? 0 },
      isLimited: config.isLimited ?? (() => false),
      recordStreamFailure: vi.fn(() => ({ hardLimited: false })),
      tryStream: vi.fn(async (ref: string) => {
        opened.push(ref);
        return { stream: (async function* () {})() };
      }),
    },
  });
  return { world, opened };
}

describe('the routerLog line of the wedged-provider narration', () => {
  it('logs the skip with the "— skipping its models for" wording', async () => {
    vi.mocked(routerLog).mockClear();
    const world = walkStubWorld({
      ctxOverrides: {
        tryStream: vi.fn(async () => {
          throw new Error('kaput');
        }),
        observeProviderFailure: vi.fn(() => true),
        cache: {
          provider_breaker: {
            prov: {
              open_until: Date.now() + 60_000,
              evidence: { 'prov/a': { at: Date.now(), kind: 'mystery_kind' } },
            },
          },
        },
      },
    });
    await world.run(['prov/a']);
    expect(routerLog).toHaveBeenCalledWith(
      expect.stringContaining('— skipping its models for 2 min')
    );
  });
});

describe('the forced half-open breaker probe', () => {
  it('labels a probe whose consume throws as the probe attempt in the aggregate error', async () => {
    const { world } = probeWorld({
      consume: vi.fn(async () => {
        throw new Error('bridge exploded');
      }),
    });
    const { events } = await world.run(['wp/x-1', 'wq/y-1']);
    expect(errorText(events)).toContain(
      'probing wedged provider (forced half-open probe): bridge exploded'
    );
  });

  it("releases the probe candidate's local concurrency slot after a failed probe", async () => {
    const { world } = probeWorld();
    await world.run(['wp/x-1', 'wq/y-1']);
    expect(world.ctx.releaseLocalSlot).toHaveBeenCalledTimes(1);
    expect(world.ctx.releaseLocalSlot).toHaveBeenCalledWith('wq/y-1');
  });

  it('a failed probe behind all-open breakers does not fall into the cooldown collapse', async () => {
    const { world, opened } = probeWorld({ isLimited: () => true, limitSecs: 30 });
    const { text, events } = await world.run(['wp/x-1', 'wq/y-1']);
    // The probe is the walk's last resort — breaker-dead-ended candidates
    // must not get a second, cooldown-collapse retry after the probe failed.
    expect(opened).toEqual(['wq/y-1']);
    expect(text).not.toContain('All models in cooldown');
    expect(errorText(events)).toContain('candidate(s) failed');
  });
});

describe('the total cooldown collapse fires only for an all-cooldown batch', () => {
  it('does not retry when only some of the failed candidates are in cooldown', async () => {
    const opened: string[] = [];
    const world = walkStubWorld({
      results: { '*': { ok: false, reason: 'empty_response' } },
      ctxOverrides: {
        isLimited: (ref: string) => ref === 'wp/x-1',
        router: { setCurModel: vi.fn(), limitSecs: () => 30 },
        recordStreamFailure: vi.fn(() => ({ hardLimited: false })),
        tryStream: vi.fn(async (ref: string) => {
          opened.push(ref);
          return { stream: (async function* () {})() };
        }),
      },
    });
    const { text, events } = await world.run(['wp/x-1', 'wq/y-1']);
    // wp/x-1 was skipped as in cooldown and wq/y-1 failed live — a mixed
    // batch is not the total collapse the retry is reserved for.
    expect(opened).toEqual(['wq/y-1']);
    expect(text).not.toContain('All models in cooldown');
    expect(errorText(events)).toContain('All 2 candidate(s) failed');
  });
});

describe('the hard-limit narration of a collapse retry', () => {
  function collapseLabelWorld(result: unknown) {
    return walkStubWorld({
      results: { '*': result },
      ctxOverrides: {
        isLimited: () => true,
        router: { setCurModel: vi.fn(), limitSecs: () => 0 },
        recordStreamFailure: vi.fn(() => ({ hardLimited: true })),
      },
    });
  }

  it('narrates a hard-limited rate_limit_exceeded retry as "rate limit/spend limit reached"', async () => {
    const world = collapseLabelWorld({ ok: false, reason: 'rate_limit_exceeded' });
    const { text } = await world.run(['wp/x-1', 'wq/y-1']);
    expect(text).toContain('> [router] wp/x-1 — rate limit/spend limit reached');
    expect(text).not.toContain('empty response');
  });

  it('narrates a hard-limited stall_timeout retry as "stream stalled (likely rate limit)"', async () => {
    const world = collapseLabelWorld({ ok: false, reason: 'stall_timeout' });
    const { text } = await world.run(['wp/x-1', 'wq/y-1']);
    expect(text).toContain('> [router] wp/x-1 — stream stalled (likely rate limit)');
    expect(text).not.toContain('empty response');
  });
});

describe('the forced probe failure bookkeeping', () => {
  it('records a failed probe and feeds it to the breaker seam (#3154, #3155)', async () => {
    const { world } = probeWorld({
      result: { ok: false, reason: 'provider_error', detail: 'HTTP 503 upstream' },
    });
    await world.run(['wp/x-1', 'wq/y-1']);
    expect(world.ctx.recordStreamFailure).toHaveBeenCalledWith(
      'wq/y-1',
      'provider_error',
      undefined,
      'HTTP 503 upstream'
    );
    expect(world.ctx.observeProviderFailure).toHaveBeenCalledWith(
      'wq/y-1',
      'provider_error',
      'HTTP 503 upstream'
    );
  });

  it('does the same for a probe whose consume throws (#3159, #3161, #3163)', async () => {
    const { world } = probeWorld({
      consume: vi.fn(async () => {
        throw new Error('bridge exploded');
      }),
    });
    await world.run(['wp/x-1', 'wq/y-1']);
    expect(world.ctx.observeFailure).toHaveBeenCalledWith('wq/y-1', 'bridge exploded');
    expect(world.ctx.recordStreamFailure).toHaveBeenCalledWith(
      'wq/y-1',
      'provider_error',
      undefined,
      'bridge exploded'
    );
    expect(world.ctx.observeProviderFailure).toHaveBeenCalledWith(
      'wq/y-1',
      'provider_error',
      'bridge exploded'
    );
  });

  it('books the probe stream time as a duration (#3166)', async () => {
    const { world } = probeWorld();
    await world.run(['wp/x-1', 'wq/y-1']);
    expect(world.ctx.addTurnStreamMs).toHaveBeenCalled();
    for (const [ms] of world.ctx.addTurnStreamMs.mock.calls) expect(ms).toBeLessThan(60_000);
  });
});

describe('the total cooldown collapse retry', () => {
  afterEach(() => vi.useRealTimers());

  function collapseWorld(config: {
    result?: unknown;
    consume?: (ref: string) => unknown;
    limitSecs?: number;
    waitMaxMs?: number;
  }) {
    return walkStubWorld({
      results: { '*': config.result ?? { ok: false, reason: 'empty_response' } },
      ...(config.consume ? { consume: config.consume } : {}),
      ctxOverrides: {
        isLimited: () => true,
        router: { setCurModel: vi.fn(), limitSecs: () => config.limitSecs ?? 0 },
        getRateLimitWaitMaxMs: () => config.waitMaxMs ?? 0,
        recordStreamFailure: vi.fn(() => ({ hardLimited: false })),
      },
    });
  }

  it('force-retries without waiting when the wait budget is zero (#3199, #3200, #3215)', async () => {
    vi.mocked(routerLog).mockClear();
    const world = collapseWorld({ limitSecs: 0, waitMaxMs: 0 });
    const { text } = await world.run(['wp/x-1', 'wq/y-1']);
    expect(text).toContain('All models in cooldown, retrying wp/x-1 (shortest cooldown, 0s)...');
    expect(text).not.toContain('waiting');
    expect(routerLog).toHaveBeenCalledWith(
      '[router] Total cooldown collapse — all 2 candidate(s) in cooldown. Force-retrying wp/x-1 (0s remaining).'
    );
  }, 10_000);

  it('force-retries when the shortest cooldown is longer than the budget (#3199)', async () => {
    const world = collapseWorld({ limitSecs: 60, waitMaxMs: 5_000 });
    const { text } = await world.run(['wp/x-1', 'wq/y-1']);
    expect(text).toContain('All models in cooldown, retrying wp/x-1 (shortest cooldown, 60s)...');
    expect(text).not.toContain('waiting');
  });

  it('waits for the shortest cooldown inside the budget and logs it (#3208)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    vi.mocked(routerLog).mockClear();
    const world = collapseWorld({ limitSecs: 1, waitMaxMs: 5_000 });
    let settled = false;
    const run = world.run(['wp/x-1', 'wq/y-1']).finally(() => {
      settled = true;
    });
    // 1 s cooldown + 2 s grace: still waiting before that, done after it.
    await vi.advanceTimersByTimeAsync(2_500);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    await run;
    expect(routerLog).toHaveBeenCalledWith(
      '[router] Total cooldown collapse — all 2 candidate(s) in cooldown. Waiting 1s for wp/x-1 (shortest cooldown), then retrying.'
    );
  });

  it('raises the compaction error with the overflow detail (#3258)', async () => {
    const world = collapseWorld({
      result: { ok: false, reason: 'context_overflow', detail: 'window is 8k' },
    });
    const { events } = await world.run(['wp/x-1', 'wq/y-1']);
    expect(errorText(events)).toContain('prompt is too long: window is 8k');
  });

  it('falls back to the token estimate when the overflow has no detail (#3259)', async () => {
    const world = collapseWorld({ result: { ok: false, reason: 'context_overflow' } });
    const { events } = await world.run(['wp/x-1', 'wq/y-1']);
    expect(errorText(events)).toContain(
      'prompt is too long: 100 tokens exceeds the maximum context length'
    );
  });

  it('records a repetition loop of the retry under its own reason (#3270)', async () => {
    const world = collapseWorld({
      result: { ok: false, reason: 'repetition_loop', detail: 'abab' },
    });
    await world.run(['wp/x-1', 'wq/y-1']);
    expect(world.ctx.recordStreamFailure).toHaveBeenCalledWith(
      'wp/x-1',
      'repetition_loop',
      undefined,
      'abab'
    );
  });

  it('records, observes and aggregates a retry whose consume throws (#3302, #3303, #3304, #3306)', async () => {
    const world = collapseWorld({
      consume: vi.fn(async () => {
        throw new Error('kaput');
      }),
    });
    const { events } = await world.run(['wp/x-1', 'wq/y-1']);
    expect(errorText(events)).toContain('wp/x-1: kaput');
    expect(world.ctx.observeFailure).toHaveBeenCalledWith('wp/x-1', 'kaput');
    expect(world.ctx.recordStreamFailure).toHaveBeenCalledWith(
      'wp/x-1',
      'provider_error',
      undefined,
      'kaput'
    );
  });

  it('books the retry stream time as a duration and releases its local slot (#3309, #3314)', async () => {
    const world = collapseWorld({});
    await world.run(['wp/x-1', 'wq/y-1']);
    expect(world.ctx.releaseLocalSlot).toHaveBeenCalledWith('wp/x-1');
    // Both candidates were pre-skipped, so the retry is the only stream: its
    // sample must exist.
    expect(world.ctx.addTurnStreamMs).toHaveBeenCalledTimes(1);
    for (const [ms] of world.ctx.addTurnStreamMs.mock.calls) expect(ms).toBeLessThan(60_000);
  });
});
