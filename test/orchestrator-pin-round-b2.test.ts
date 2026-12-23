// test/orchestrator-pin-round-b2.test.ts — batch 2 of
// docs/plans/2026-11-24-orchestrator-pin-round.md: the fallback cascade and
// the all-errors tail of src/stream-orchestrator.ts.
//
// Pinned here (the mutant is killed by one of these tests):
//   - the fallback group must have a candidate list (fb?.candidates?.length)
//   - the cascade label: the recursive walk is narrated as
//     "<outer label>→<fallback group>" (the label is user-visible narration)
//   - the aggregate error names the failure lines (join, overflow hint)
//   - extractPreviousUserMessage skips the trailing non-user messages of a
//     tool follow-up, so the previous REAL user turn is the one that counts
//
// Ruled EQUIVALENT (see docs/mutation-triage.md, pin round batch B2):
//   - `allErrors.length > 0` / `>= 0` at the cascade and at the tail (and the
//     `allFailed` / `candidates.length > 0` terms of the breaker probe): every
//     walk-loop `continue` pushes an error, a successful attempt returns, and
//     the empty-candidate guard returns earlier, so the tail always runs with
//     a non-empty allErrors and candidates.
//   - `contextOverflowSkips > 0` → true: the condition is then
//     `skips === allErrors.length`, which is false for 0 skips because
//     allErrors is never empty at that point.

import { isContextOverflow } from '@earendil-works/pi-ai/compat';
import { describe, it, expect, vi } from 'vitest';
import { walkStubWorld } from './helpers/walk-stub-ctx.ts';
import { followUpWorld } from './helpers/dynamic-group-world.ts';

vi.mock('../src/logger.ts', async (orig) => {
  const actual = await orig<typeof import('../src/logger.ts')>();
  return { ...actual, debugLog: vi.fn(), routerLog: vi.fn(), warnLog: vi.fn(), errorLog: vi.fn() };
});

function errorText(events: unknown[]): string {
  const err = events.find((e: any) => e.type === 'error') as any;
  expect(err).toBeDefined();
  return (err.error?.content ?? []).map((c: any) => String(c?.text ?? '')).join('');
}

/** `standard` fails on prov/a and falls back to `simple`, which serves prov/b. */
function cascadeWorld(
  simple: Record<string, unknown> = { selected: 'prov/b', candidates: ['prov/b'] }
) {
  return walkStubWorld({
    results: { 'prov/a': { ok: false, reason: 'mA' }, 'prov/b': { ok: true } },
    ctxOverrides: {
      cfg: {
        model_groups: {
          standard: { method: 'best', fallback_groups: ['simple'] },
          simple: { method: 'best' },
        },
        model_metrics: {},
        providers: {},
      },
      resolve: (name: string) => (name === 'simple' ? simple : null),
    },
  });
}

describe('the fallback cascade', () => {
  it('a fallback group that resolves without candidates is skipped, not a TypeError', async () => {
    const world = cascadeWorld({ selected: 'prov/x' });
    const { events } = await world.run(['prov/a'], undefined, { groupName: 'standard' });
    const text = errorText(events);
    expect(text).toContain('All 1 candidate(s) failed');
    expect(text).not.toContain('Routing failed');
  });

  it('the fallback walk is narrated under the outer label', async () => {
    const world = cascadeWorld();
    const { text } = await world.run(['prov/a'], undefined, {
      label: 'coding → standard',
      groupName: 'standard',
    });
    expect(text).toContain('> [router] coding → standard→simple · prov/b');
  });

  it('without an outer label the fallback walk is narrated under its group chain', async () => {
    const world = cascadeWorld();
    const { text } = await world.run(['prov/a'], undefined, { groupName: 'standard' });
    expect(text).toContain('> [router] standard→simple · prov/b');
    expect(text).not.toContain('undefined');
  });
});

describe('the aggregate error of an exhausted walk', () => {
  it('joins the failure lines with newlines and adds no overflow hint when none overflowed', async () => {
    const world = walkStubWorld({
      results: {
        'prov/a': { ok: false, reason: 'mA' },
        'prov/b': { ok: false, reason: 'mB' },
      },
    });
    const { events } = await world.run(['prov/a', 'prov/b'], undefined, { groupName: 'standard' });
    expect(errorText(events)).toBe(
      '[router] All 2 candidate(s) failed:\n  • prov/a: mA\n  • prov/b: mB'
    );
  });

  it('appends the compaction hint when SOME failure is an overflow error', async () => {
    const world = walkStubWorld({
      results: {
        // an overflow error pattern, not a text-delta pattern
        'prov/a': { ok: false, reason: 'maximum context length is 100 tokens' },
        'prov/b': { ok: false, reason: 'mB' },
      },
    });
    const { events } = await world.run(['prov/a', 'prov/b'], undefined, { groupName: 'standard' });
    const text = errorText(events);
    expect(text).toContain('• prov/a: maximum context length is 100 tokens');
    expect(text).toContain('\n(Detected overflow in stream — Pi should compact and retry.)');
    // The hint is only true if Pi's own detector sees it in errorMessage.
    const err: any = events.find((e: any) => e.type === 'error');
    expect(isContextOverflow(err.error, 400_000)).toBe(true);
  });

  const exhausted = async (results: unknown[], candidates = ['prov/a', 'prov/b']) => {
    let n = 0;
    const world = walkStubWorld({
      consume: () => results[Math.min(n++, results.length - 1)],
      ctxOverrides: { getRateLimitWaitMaxMs: () => 60_000 },
    });
    const { events } = await world.run(candidates, undefined, { groupName: 'standard' });
    const err: any = events.find((e: any) => e.type === 'error');
    return { asksForCompaction: isContextOverflow(err.error, 400_000), text: errorText(events) };
  };
  const failed = { ok: false, reason: 'provider_error', detail: '500' };

  it('remembers a provider overflow rejection when the larger models fail too', async () => {
    const { asksForCompaction } = await exhausted([
      { ok: false, reason: 'context_overflow' },
      failed,
    ]);
    expect(asksForCompaction).toBe(true);
  });

  it('remembers an overflow from the retry after a rate-limit wait', async () => {
    const { asksForCompaction } = await exhausted(
      [
        { ok: false, reason: 'rate_limit_exceeded', resetAtMs: Date.now() + 10 },
        { ok: false, reason: 'context_overflow' },
      ],
      ['prov/a']
    );
    expect(asksForCompaction).toBe(true);
  }, 15_000);

  it("does not read the model's own looping prose as an overflow", async () => {
    const { asksForCompaction, text } = await exhausted([
      { ok: false, reason: 'repetition_loop', detail: 'the context window is' },
    ]);
    expect(asksForCompaction).toBe(false);
    expect(text).not.toContain('Pi should compact');
  });

  it('keeps a provider detail Pi would dismiss out of the overflow message', async () => {
    const { asksForCompaction } = await exhausted(
      [{ ok: false, reason: 'context_overflow', detail: 'maximum context length hit, rate limit' }],
      ['prov/a']
    );
    expect(asksForCompaction).toBe(true);
  });

  const asks = async (world: ReturnType<typeof walkStubWorld>) => {
    const { events } = await world.run(['prov/a'], undefined, { groupName: 'standard' });
    const err: any = events.find((e: any) => e.type === 'error');
    return isContextOverflow(err.error, 400_000);
  };
  const overflow = { ok: false, reason: 'context_overflow', detail: 'context window, rate limit' };

  it('reads the overflow wording of a stream that threw', async () => {
    const threw = { ok: false, reason: 'stream_threw', detail: 'maximum context length hit' };
    expect(await asks(walkStubWorld({ results: { '*': threw } }))).toBe(true);
  });

  it('a window skip inside tryStream asks for compaction when the window could hold it', async () => {
    const skippedAt = (window: number) =>
      walkStubWorld({
        ctxOverrides: {
          tryStream: async () => null,
          skipReasons: new Map([['prov/a', `context window ${window} < 500000 tokens needed`]]),
        },
      });
    expect(await asks(skippedAt(400_000))).toBe(true);
    expect(await asks(skippedAt(8_000))).toBe(false);
  });

  it('the forced breaker probe remembers its overflow', async () => {
    const world = walkStubWorld({
      results: { '*': { ok: false, reason: 'context_overflow' } },
      breakerOpen: ['prov/a'],
      ctxOverrides: {
        cache: {
          provider_breaker: {
            prov: { open_until: Date.now() + 60_000, trip_count: 1, evidence: [] },
          },
        },
        router: { setCurModel: () => {}, limitSecs: () => 0 },
      },
    });
    expect(await asks(world)).toBe(true);
    expect(world.attempts.map((a) => a.ref)).toEqual(['prov/a']);
  });

  it('the cooldown collapse keeps a rate-limit detail out of its overflow message', async () => {
    let cooling = false;
    let n = 0;
    const world = walkStubWorld({
      consume: () => (n++ === 0 ? failed : overflow),
      ctxOverrides: {
        isLimited: () => cooling,
        recordStreamFailure: () => {
          cooling = true;
          return { hardLimited: false };
        },
        router: { setCurModel: () => {}, limitSecs: () => 100 },
      },
    });
    expect(await asks(world)).toBe(true);
    expect(world.attempts).toHaveLength(2);
  });
});

describe('extractPreviousUserMessage', () => {
  it('takes the last real USER message before the current prompt, truncated to 150 chars', async () => {
    const w = followUpWorld();
    const msgs = [
      { role: 'user', content: 'x'.repeat(200), timestamp: 1 },
      { role: 'assistant', content: [{ type: 'text', text: 'assistant answer' }], timestamp: 2 },
      { role: 'user', content: 'current prompt', timestamp: 3 },
    ];
    await w.open(msgs);
    const opts = w.classifyPrompt.mock.calls[0][1];
    expect(opts.context.previousUserMessage).toBe('x'.repeat(150));
  });

  it('skips the trailing non-user messages of a tool follow-up', async () => {
    const w = followUpWorld();
    const msgs = [
      { role: 'user', content: 'first prompt', timestamp: 1 },
      { role: 'assistant', content: [{ type: 'text', text: 'reply' }], timestamp: 2 },
      { role: 'user', content: 'current prompt', timestamp: 3 },
      { role: 'assistant', content: [{ type: 'text', text: 'tool call' }], timestamp: 4 },
    ];
    await w.open(msgs);
    const opts = w.classifyPrompt.mock.calls[0][1];
    expect(opts.context.previousUserMessage).toBe('first prompt');
  });
});
