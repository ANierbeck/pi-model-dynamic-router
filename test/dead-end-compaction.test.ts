// Plan 2026-12-23-dead-end-error-must-compact: Pi decides on auto-compaction
// from `errorMessage` alone, so a dead end that compaction would fix has to say
// so there. Asserted with Pi's own detector, not with a copy of its patterns.

import { describe, it, expect } from 'vitest';
import { isContextOverflow } from '@earendil-works/pi-ai/compat';
import { normalizeContext } from '@earendil-works/pi-ai';

import {
  BASE_CONFIG,
  cloudModel,
  drainStream,
  errorStream,
  streamErrorText,
  withIsolatedRouter,
} from './helpers/drive-stream-env.ts';

// ~100k estimated tokens: too large for every window below 400k used here.
const BIG_TURN = { messages: [{ role: 'user', content: 'x '.repeat(200_000) }] };
const HINT = 'Pi should compact and retry';

const sized = (provider: string, id: string, contextWindow: number) => ({
  ...cloudModel(provider, id),
  contextWindow,
});
const CONFIG = {
  ...BASE_CONFIG,
  gdpval_builtin: { 'small-1': 1000, 'big-1': 990, 'lo-1': 800 },
};

async function deadEnd(config: any, models: any[], context: any = BIG_TURN) {
  let error: any;
  let text = '';
  let called: string[] = [];
  await withIsolatedRouter(config, models, async ({ groupStream, streamSimple }) => {
    streamSimple.mockImplementation(() => errorStream('500 internal server error'));
    const events = await drainStream(
      await Promise.resolve(groupStream({ provider: 'standard', id: 'standard' }, context, {}))
    );
    error = (events.find((e: any) => e.type === 'error') as any)?.error;
    text = streamErrorText(events);
    called = streamSimple.mock.calls.map((c: any[]) => c[0].id);
  });
  return { error, text, called };
}

describe('dead-end walk: ask Pi to compact when that opens a skipped candidate', () => {
  it('one candidate skipped for its window, the other really failed', async () => {
    const { error, text, called } = await deadEnd(CONFIG, [
      sized('small-a', 'small-1', 64_000),
      sized('big-provider', 'big-1', 400_000),
    ]);

    expect(called).toEqual(['big-1']);
    expect(isContextOverflow(error, 400_000)).toBe(true);
    expect(text).toContain(HINT);
    expect(text).toContain('• small-a/small-1: skipped, context window 64000');
  }, 30_000);

  it('the window skip happened in an earlier group of the fallback cascade', async () => {
    const { error, called } = await deadEnd(
      {
        ...CONFIG,
        model_groups: {
          standard: { fallback_groups: ['simple'], min_gdpval: 900, max_cost: 1000 },
          simple: { fallback_groups: [], min_gdpval: 0, max_gdpval: 899, max_cost: 1000 },
        },
      },
      [
        sized('small-a', 'small-1', 64_000),
        sized('big-provider', 'big-1', 400_000),
        sized('lo-provider', 'lo-1', 400_000),
      ]
    );

    // A lone candidate is force-retried by the cooldown collapse, hence a set.
    expect([...new Set(called)]).toEqual(['big-1', 'lo-1']);
    expect(isContextOverflow(error, 400_000)).toBe(true);
  }, 30_000);

  // The floor is what compaction can reach: Pi's kept history (24,000 tokens
  // here) plus the system prompt and tools, which compaction does not shrink.
  const skipped = (contextWindow: number, context: any = BIG_TURN) =>
    deadEnd(
      CONFIG,
      [sized('small-a', 'small-1', contextWindow), sized('big-provider', 'big-1', 400_000)],
      context
    );

  it('a skipped window that just holds a compacted session asks for compaction', async () => {
    const { error } = await skipped(30_144);

    expect(isContextOverflow(error, 400_000)).toBe(true);
  }, 30_000);

  it('a skipped window too small for a compacted session neither asks nor claims to', async () => {
    const { error, text } = await skipped(30_143);

    expect(error.errorMessage).toBe('[router] All 2 candidate(s) failed.');
    expect(text).not.toContain(HINT);
  }, 30_000);

  it('counts the system prompt, which compaction does not shrink', async () => {
    const plain = await skipped(40_000);
    const prompted = await skipped(
      40_000,
      normalizeContext({ ...BIG_TURN, systemPrompt: 'x '.repeat(40_000) } as any)
    );

    expect(isContextOverflow(plain.error, 400_000)).toBe(true);
    expect(isContextOverflow(prompted.error, 400_000)).toBe(false);
    expect(prompted.text).not.toContain(HINT);
  }, 30_000);

  it('skips a window when transcript sections and tools do not fit', async () => {
    const context = normalizeContext({
      messages: [
        {
          role: 'system',
          content: '',
          sections: { preamble: 'x '.repeat(40_000) },
          toolsAdded: [{ name: 'read', description: 'read', parameters: { type: 'object' } }],
          timestamp: 0,
        },
        { role: 'user', content: 'hello', timestamp: 1 },
      ],
    } as any);
    const { called } = await deadEnd(
      CONFIG,
      [sized('small-a', 'small-1', 20_000), sized('big-provider', 'big-1', 400_000)],
      context
    );

    expect(called).toEqual(['big-1']);
  }, 30_000);

  it('an ordinary failure without a window skip stays an ordinary failure', async () => {
    const { error, text } = await deadEnd(CONFIG, [sized('big-provider', 'big-1', 400_000)]);

    expect(error.errorMessage).toMatch(/^\[router\] All \d+ candidate\(s\) failed\.$/);
    expect(text).not.toContain(HINT);
  }, 30_000);
});
