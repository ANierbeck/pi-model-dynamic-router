// test/orchestrator-overflow-parse.test.ts — batch A of
// docs/plans/2026-12-12-orchestrator-false-kills.md.
//
// extractContextWindowFromError is private to stream-orchestrator.ts, and
// test/overflow-try-larger.test.ts tests its own copy of it, which cannot kill
// a mutant in src/. These pins drive the real function through the overflow
// path of driveStream and read its result off the ctx seams: whether the
// discovered window reaches updateModelContextWindow, and what the terminal
// error says.
//
//   #1990 `!detail` → false        — an overflow without detail must not throw
//   #1997 `||` → `&&` (cw/req)     — a message with only one of the two numbers
//                                    yields no discovered window
//   #2001 `!cw || !req` → false    — a zero window or zero requested count is
//                                    not a discovery (the `&&` mutant #2002
//                                    of the same line, an OPEN row of the pin
//                                    round, is killed by these tests too)

import { describe, it, expect, vi } from 'vitest';
import { walkStubWorld } from './helpers/walk-stub-ctx.ts';

vi.mock('../src/logger.ts', async (orig) => {
  const actual = await orig<typeof import('../src/logger.ts')>();
  return { ...actual, debugLog: vi.fn(), routerLog: vi.fn(), warnLog: vi.fn(), errorLog: vi.fn() };
});

/** One candidate that overflows with `detail`; returns the world after the walk. */
async function overflow(detail: string | undefined) {
  const world = walkStubWorld({
    results: { '*': { ok: false, reason: 'context_overflow', ...(detail ? { detail } : {}) } },
  });
  const out = await world.run(['prov/a']);
  const error = out.events.find((e: any) => e.type === 'error') as any;
  return { world, errorMessage: String(error?.error?.errorMessage ?? '') };
}

describe('context overflow detail parsing (through driveStream)', () => {
  it('a window and a requested count are discovered and recorded for the ref', async () => {
    const { world } = await overflow(
      'maximum context length is 8192 tokens, however you requested about 9000 tokens'
    );
    expect(world.ctx.updateModelContextWindow).toHaveBeenCalledWith('prov/a', 8192);
  });

  it('an overflow without any detail does not throw and falls back to the token estimate', async () => {
    const { world, errorMessage } = await overflow(undefined);
    expect(world.ctx.updateModelContextWindow).not.toHaveBeenCalled();
    expect(errorMessage).toContain('prompt is too long: 100 tokens exceeds');
  });

  it('a message with the window but no requested count discovers nothing and does not throw', async () => {
    const { world, errorMessage } = await overflow('maximum context length is 8192 tokens');
    expect(world.ctx.updateModelContextWindow).not.toHaveBeenCalled();
    expect(errorMessage).toContain('prompt is too long: maximum context length is 8192 tokens');
  });

  it('a message with the requested count but no window discovers nothing and does not throw', async () => {
    const { world } = await overflow('requested about 9000 tokens');
    expect(world.ctx.updateModelContextWindow).not.toHaveBeenCalled();
  });

  it('a zero window is not a discovery', async () => {
    const { world } = await overflow(
      'maximum context length is 0 tokens, however you requested about 9000 tokens'
    );
    expect(world.ctx.updateModelContextWindow).not.toHaveBeenCalled();
  });

  it('a zero requested count is not a discovery', async () => {
    const { world } = await overflow(
      'maximum context length is 8192 tokens, however you requested about 0 tokens'
    );
    expect(world.ctx.updateModelContextWindow).not.toHaveBeenCalled();
  });
});
