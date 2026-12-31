// `/router cooldowns` shows when a provider limit resets. The line is English,
// so the clock must not follow the host's locale (12h vs 24h).
import { describe, it, expect, vi } from 'vitest';
import { createCommands } from '../src/commands.ts';

describe('/router cooldowns reset time', () => {
  it('prints a 24-hour clock on every machine', async () => {
    // "No locale given" means US 12-hour here, so a bare call fails anywhere.
    const original = Date.prototype.toLocaleTimeString;
    using _locale = vi.spyOn(Date.prototype, 'toLocaleTimeString').mockImplementation(function (
      this: Date,
      locales?: Intl.LocalesArgument,
      options?
    ) {
      return original.call(this, locales ?? 'en-US', options);
    });
    let handler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
    const notes: string[] = [];
    createCommands({
      pi: {
        registerCommand: (_n: string, d: { handler: typeof handler }) => (handler = d.handler),
      },
      load: () => {},
      router: { setSessionCtx: () => {} },
      cfg: { model_groups: {} },
      cache: {},
      rateLimitManager: {
        listLimits: () => [
          { ref: 'p/m', secs: 60, hits: 1, resetAtMs: new Date(2027, 0, 1, 15, 30, 0).getTime() },
        ],
      },
    } as never);

    await handler!('cooldowns', { ui: { notify: (text: string) => notes.push(text) } });

    expect(notes.join('\n')).toContain('(provider reset 15:30:00)');
  });
});
