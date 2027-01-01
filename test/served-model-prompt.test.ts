import { describe, expect, it, vi } from 'vitest';
import { getCurrentSystemPrompt } from '@earendil-works/pi-ai';

import { createStreamProxy } from '../src/stream-proxy.ts';
import {
  BASE_CONFIG,
  cloudModel,
  drainStream,
  emptyStream,
  successStream,
  withIsolatedRouter,
} from './helpers/drive-stream-env.ts';

const SECTION = 'router_served_model';

function lineFor(model: { provider: string; id: string }): string {
  return `You are currently served by ${model.provider}/${model.id}.`;
}

function transcriptContext(): any {
  return {
    messages: [
      {
        role: 'system',
        content: 'Base prompt',
        sections: { existing_section: 'Keep me' },
        timestamp: 0,
      },
      { role: 'user', content: 'hello', timestamp: 1 },
    ],
  };
}

function directProxy(useRuntime: boolean): {
  proxy: ReturnType<typeof createStreamProxy>;
  streamSimple: ReturnType<typeof vi.fn>;
  model: ReturnType<typeof cloudModel>;
} {
  const model = cloudModel('acme', 'model-a');
  const streamSimple = vi.fn(() => ({}) as any);
  const registry: any = {
    find: () => model,
    getApiKeyForProvider: async () => 'k',
    getProvider: () => ({ streamSimple }),
  };
  if (useRuntime) registry.runtime = { streamSimple };
  const rt = {
    cfg: { model_groups: {}, providers: {} },
    localStreamsInFlight: 0,
    OLLAMA_MAX_CONCURRENT_STREAMS: 1,
    registerFreeModelOnDemand: async (): Promise<boolean> => false,
    resolve: () => null,
    sessionCtx: { modelRegistry: registry },
    skipReasons: new Map(),
    streamOrchestrator: {},
    turnModel: '',
    cacheWarmTarget: '',
    unavailableReason: (): null => null,
    declareCacheEconomics: (): void => {},
  };
  return { proxy: createStreamProxy(rt as any), streamSimple, model };
}

describe('driving: the forwarded prompt names the serving model', () => {
  it('adds the section on the runtime path without mutating the input context', async () => {
    const { proxy, streamSimple, model } = directProxy(true);
    const context = transcriptContext();
    const head = context.messages[0];

    const result = await proxy.tryStream('acme/model-a', context, {});

    expect(result).not.toBeNull();
    const forwarded = streamSimple.mock.calls[0][1];
    expect(forwarded.messages[0].sections?.[SECTION]).toBe(lineFor(model));
    expect(getCurrentSystemPrompt(forwarded.messages)).toContain(lineFor(model));
    expect(forwarded).not.toBe(context);
    expect(forwarded.messages[0]).not.toBe(head);
    expect(forwarded.messages[0].sections.existing_section).toBe('Keep me');
    expect(forwarded.messages[1]).toBe(context.messages[1]);
    expect(head.sections).toEqual({ existing_section: 'Keep me' });
  });

  it('adds the same section on the provider-fallback path', async () => {
    const { proxy, streamSimple, model } = directProxy(false);
    const context = transcriptContext();

    await proxy.tryStream('acme/model-a', context, {});

    const forwarded = streamSimple.mock.calls[0][1];
    expect(forwarded.messages[0].sections?.[SECTION]).toBe(lineFor(model));
    expect(getCurrentSystemPrompt(forwarded.messages)).toContain(lineFor(model));
  });

  it('names each cascade candidate, including the fallback that answers', async () => {
    const config = {
      ...BASE_CONFIG,
      model_groups: {
        standard: { fallback_groups: ['simple'], min_gdpval: 900, max_cost: 1000 },
        simple: { fallback_groups: [], min_gdpval: 0, max_gdpval: 899, max_cost: 1000 },
      },
      gdpval_builtin: { 'hi-1': 1000, 'lo-1': 800 },
    };
    const models = [cloudModel('hi-provider', 'hi-1'), cloudModel('lo-provider', 'lo-1')];

    await withIsolatedRouter(config, models, async ({ groupStream, streamSimple }) => {
      streamSimple.mockImplementation((model: any) =>
        model.id === 'lo-1' ? successStream('fallback answered') : emptyStream()
      );
      const context = transcriptContext();

      await drainStream(groupStream({ provider: 'standard', id: 'standard' }, context, {}));

      expect(streamSimple.mock.calls.map((call: any[]) => call[0].id)).toEqual(['hi-1', 'lo-1']);
      for (const call of streamSimple.mock.calls) {
        const [served, forwarded] = call;
        expect(forwarded.messages[0].sections?.[SECTION]).toBe(lineFor(served));
        expect(getCurrentSystemPrompt(forwarded.messages)).toContain(lineFor(served));
      }
      expect(context.messages[0].sections).toEqual({ existing_section: 'Keep me' });
    });
  }, 30_000);

  it('adds the same section when Pi warms the served model cache', async () => {
    const config = { ...BASE_CONFIG, gdpval_builtin: { 'model-a': 1000 } };
    const models = [cloudModel('acme', 'model-a')];

    await withIsolatedRouter(config, models, async ({ groupStream, streamSimple }) => {
      streamSimple.mockImplementation(() => successStream('reply'));
      const context = transcriptContext();
      const groupModel = { provider: 'standard', id: 'standard' };
      await drainStream(groupStream(groupModel, context, { sessionId: 'S' }));
      streamSimple.mockClear();

      await drainStream(
        groupStream(groupModel, context, {
          sessionId: 'S',
          apiKey: 'router-virtual',
          maxTokens: 1,
          disableContinuation: true,
          maxRetries: 0,
        })
      );

      expect(streamSimple).toHaveBeenCalledTimes(1);
      const [served, forwarded] = streamSimple.mock.calls[0];
      expect(forwarded.messages[0].sections?.[SECTION]).toBe(lineFor(served));
      expect(getCurrentSystemPrompt(forwarded.messages)).toContain(lineFor(served));
      expect(context.messages[0].sections).toEqual({ existing_section: 'Keep me' });
    });
  }, 30_000);
});

describe('verification: contexts without a leading system message stay unchanged', () => {
  it('forwards the original context without adding a section', async () => {
    const { proxy, streamSimple } = directProxy(true);
    const context = { messages: [{ role: 'user', content: 'hello' }] };

    await proxy.tryStream('acme/model-a', context as any, {});

    const forwarded = streamSimple.mock.calls[0][1];
    expect(forwarded).toBe(context);
    expect(getCurrentSystemPrompt(forwarded.messages)).not.toContain('You are currently served by');
  });
});
