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

import { describe, it, expect, vi } from 'vitest';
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
