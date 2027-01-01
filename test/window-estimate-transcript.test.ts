import { describe, expect, it } from 'vitest';
import { normalizeContext } from '@earendil-works/pi-ai';

import { estimateInputTokens, estimateToolTokens } from '../src/context-budget.ts';
import { createContextUtils } from '../src/context-utils.ts';

const tool = {
  name: 'read',
  description: 'read a file',
  parameters: { type: 'object', properties: {} },
};

describe('transcript window estimates', () => {
  it('counts system sections and the current tool declarations', () => {
    const normalized = normalizeContext({
      systemPrompt: 's'.repeat(20_000),
      tools: [tool],
      messages: [{ role: 'user', content: 'hello', timestamp: 1 }],
    } as any);
    const context = {
      ...normalized,
      messages: [
        {
          ...normalized.messages[0],
          content: '',
          sections: { preamble: 's'.repeat(20_000) },
        },
        ...normalized.messages.slice(1),
      ],
    };

    const got = estimateInputTokens(context as any);

    expect(got).toBeGreaterThanOrEqual(5_000 + estimateToolTokens([tool]));
  });
});

describe('compaction detection with a constant system prompt', () => {
  const utils = (): ReturnType<typeof createContextUtils> =>
    createContextUtils({
      cfg: {} as any,
      EMPTY_RESPONSE_TIMEOUT_MS: 0,
      previousMessageCount: 0,
      previousTokenCount: 0,
      RATE_LIMIT_WAIT_MAX_MS: 0,
      REASONING_EMPTY_RESPONSE_TIMEOUT_MS: 0,
      sessionCtx: null,
      STALL_TIMEOUT_MS: 0,
    });

  const promptedConversation = (messageChars: number): any =>
    normalizeContext({
      systemPrompt: 's'.repeat(400_000),
      messages: Array.from({ length: 10 }, (_, index) => ({
        role: 'user',
        content: 'x'.repeat(messageChars),
        timestamp: index + 1,
      })),
    } as any);

  it('still detects a token drop when the prompt dominates both totals', () => {
    const contextUtils = utils();

    expect(contextUtils.isCompactionTurn(promptedConversation(400))).toBe(false);
    expect(contextUtils.isCompactionTurn(promptedConversation(240))).toBe(true);
  });
});
