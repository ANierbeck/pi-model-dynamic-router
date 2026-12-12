// test/orchestrator-pin-round-b1.test.ts — batch 1 of
// docs/plans/2026-11-24-orchestrator-pin-round.md (helpers L54-217, class
// helpers L366-546, driveStream L1068-1148; the OPEN rows of the N12 ledger).
//
//   #1981 the outer signal's 'abort' listener — an aborted outer request must
//         abort the candidate attempt's signal
//   #1986 abandon()'s abort reason — "router abandoned this candidate"
//   #2018/#2025 the breaker-open narration's evidence phrases: the 'failed'
//         fallback for an unknown evidence kind, and 'several distinct models
//         failed' when the open breaker has no live evidence
//   #2044 clearRun empties the run driver (a turn whose classification throws
//         must not leave the previous run behind — nor garbage in it)
//   #2140/#2145/#2149/#2151 withoutFreeTier with tools in the context: local
//         models stay, ordinary cloud models stay, and the fail-open keeps
//         the list when every candidate is free
//   #2588/#2596/#2597 the selection-batch begin/end pair of driveStream
//   #2618/#2619 failStream's user-visible and logged error texts

import { describe, it, expect, vi } from 'vitest';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { StreamOrchestrator } from '../src/stream-orchestrator.ts';
import { walkStubWorld } from './helpers/walk-stub-ctx.ts';
import { followUpWorld, followUpMessages, turnMessages } from './helpers/dynamic-group-world.ts';
import { routerLog } from '../src/logger.ts';

vi.mock('../src/logger.ts', async (orig) => {
  const actual = await orig<typeof import('../src/logger.ts')>();
  return { ...actual, debugLog: vi.fn(), routerLog: vi.fn(), warnLog: vi.fn(), errorLog: vi.fn() };
});

describe('the outer request signal reaches the candidate attempt', () => {
  it('aborting the outer signal aborts the attempt signal', async () => {
    const outer = new AbortController();
    const world = walkStubWorld({
      ctxOverrides: {
        consumeWithDetection: vi.fn(async () => {
          await new Promise((r) => setTimeout(r, 50));
          return { ok: false, reason: 'aborted' };
        }),
      },
    });
    const p = world.run(['prov/a'], { signal: outer.signal });
    await vi.waitFor(() => expect(world.attempts.length).toBe(1));
    outer.abort(new Error('user aborted'));
    expect(world.attempts[0].signal?.aborted).toBe(true);
    await p;
  });

  it('a failed attempt drops its abort listener from the caller signal', async () => {
    // The abandon() comment: "Drop the chain listener so a long cascade doesn't
    // accumulate one listener per failed candidate on the caller's signal."
    const outer = new AbortController();
    const addSpy = vi.spyOn(outer.signal, 'addEventListener');
    const removeSpy = vi.spyOn(outer.signal, 'removeEventListener');
    const world = walkStubWorld({ results: { 'prov/a': { ok: false, reason: 'mA' } } });
    await world.run(['prov/a'], { signal: outer.signal });
    // The listener that was added is the one that is removed, not any function.
    const added = addSpy.mock.calls.filter(([type]) => type === 'abort');
    expect(added).toHaveLength(1);
    expect(removeSpy).toHaveBeenCalledWith('abort', added[0][1]);
  });

  it('a failed attempt is abandoned with the reason "router abandoned this candidate"', async () => {
    const world = walkStubWorld({ results: { '*': { ok: false, reason: 'provider_error' } } });
    await world.run(['prov/a']);
    const reason = (world.attempts[0].signal as any)?.reason;
    expect(reason).toBeInstanceOf(Error);
    expect(reason.message).toBe('router abandoned this candidate');
  });
});

describe('the breaker-open narration names its evidence', () => {
  async function breakerWorld(evidence: Record<string, { at: number; kind: string }>) {
    vi.mocked(routerLog).mockClear();
    const world = walkStubWorld({
      ctxOverrides: {
        tryStream: vi.fn(async () => {
          throw new Error('kaput');
        }),
        observeProviderFailure: vi.fn(() => true),
        cache: { provider_breaker: { prov: { open_until: Date.now() + 60_000, evidence } } },
      },
    });
    await world.run(['prov/a']);
    return world;
  }

  it('an unknown evidence kind falls back to "failed"', async () => {
    await breakerWorld({ 'prov/a': { at: Date.now(), kind: 'mystery_kind' } });
    expect(routerLog).toHaveBeenCalledWith(
      expect.stringContaining('1 distinct model(s) failed within')
    );
  });

  it('an open breaker without live evidence says "several distinct models failed"', async () => {
    await breakerWorld({});
    expect(routerLog).toHaveBeenCalledWith(
      expect.stringContaining('several distinct models failed')
    );
  });
});

describe('a new turn clears the remembered run', () => {
  it('a turn whose classification throws leaves an empty run driver behind', async () => {
    const w = followUpWorld();
    await w.open(turnMessages); // run = planning, driver = claude/opus
    expect(w.ctx.runDriver).toBe('claude/opus');
    w.classifyPrompt.mockRejectedValueOnce(new Error('classifier down'));
    await w.open([...turnMessages, { role: 'user', content: 'and now?', timestamp: 3 }]);
    expect(w.ctx.runGroup).toBeNull();
    expect(w.ctx.runDriver).toBe('');
  });
});

describe('withoutFreeTier with tools in the context', () => {
  const tools = [{ name: 'bash' }];

  it('keeps a local model even though local providers count as free', async () => {
    const w = followUpWorld({
      pools: {
        planning: { candidates: ['claude/opus', 'ollama/qwen'], selected: 'claude/opus' },
      },
      ctxOverrides: { isLocalProvider: (ref: string) => ref.startsWith('ollama/') },
    });
    w.classifyAs({ category: 'planning' });
    await w.open(turnMessages);
    w.ctx.lastDynamicModel = 'ollama/qwen';
    const d = await w.open(followUpMessages, tools);
    expect(d.candidates).toContain('ollama/qwen');
  });

  it('keeps ordinary cloud models when the driver is cooling down (no keep ref)', async () => {
    const w = followUpWorld({ free: ['openrouter/cheap:free'], limited: ['claude/opus'] });
    w.classifyAs({ category: 'planning' });
    await w.open(turnMessages);
    w.ctx.lastDynamicModel = 'openrouter/cheap:free';
    const d = await w.open(followUpMessages, tools);
    expect(d.candidates).toContain('claude/sonnet');
    expect(d.candidates).not.toContain('openrouter/cheap:free');
  });

  it('fails open when every candidate is free and there is no keep ref', async () => {
    const w = followUpWorld({
      pools: {
        planning: {
          candidates: ['openrouter/a:free', 'openrouter/b:free'],
          selected: 'openrouter/a:free',
        },
        standard: { candidates: ['openrouter/c:free'], selected: 'openrouter/c:free' },
      },
      limited: ['openrouter/a:free'], // the driver is cooling down: no keep ref
    });
    w.classifyAs({ category: 'planning' });
    await w.open(turnMessages);
    w.ctx.lastDynamicModel = 'openrouter/b:free';
    const d = await w.open(followUpMessages, tools);
    // every candidate carries the :free tag: the filter empties the list and
    // the fail-open keeps it — the free current model included
    expect(d.candidates.length).toBeGreaterThan(0);
    expect(d.candidates).toContain('openrouter/b:free');
  });
});

describe('driveStream brackets the walk with the selection batch', () => {
  it('begins before the walk and ends after it, exactly once each', async () => {
    const events: string[] = [];
    const world = walkStubWorld({
      ctxOverrides: {
        selectionBatch: {
          begin: () => events.push('begin'),
          end: () => events.push('end'),
          commit: vi.fn(),
        },
      },
      consume: async (ref) => {
        events.push(`consume:${ref}`);
        return { ok: true };
      },
    });
    await world.run(['prov/a']);
    expect(events).toEqual(['begin', 'consume:prov/a', 'end']);
  });
});

describe('failStream terminates the proxy with the routing-failed text', () => {
  it('names the failure in both the visible and the logged variant', async () => {
    const world = walkStubWorld();
    const orch = new StreamOrchestrator(world.ctx);
    (orch as any).walkCandidates = async () => {
      throw new Error('boom');
    };
    const proxy = createAssistantMessageEventStream();
    const events: any[] = [];
    const done = (async () => {
      for await (const ev of proxy) events.push(ev);
    })();
    await orch.driveStream(
      proxy,
      ['prov/a'],
      { messages: [] } as any,
      undefined,
      'lbl',
      'standard'
    );
    // The proxy must be terminated (its stream ends), not merely have emitted an error.
    const outcome = await Promise.race([
      done.then(() => 'ended'),
      new Promise((r) => setTimeout(() => r('still open'), 500)),
    ]);
    expect(outcome).toBe('ended');
    const err = events.find((e) => e.type === 'error');
    expect(err).toBeDefined();
    const text = (err.error?.content ?? []).map((c: any) => String(c?.text ?? '')).join('');
    expect(text).toContain('[router] Routing failed: boom');
    expect(String(err.error?.errorMessage ?? '')).toContain('[router] routing failed: boom');
  });
});
