// test/helpers/dynamic-group-world.ts
// Shared harness for tests of the DYNAMIC path of StreamOrchestrator.groupStream
// (classification → group → candidate list): a stub context with named groups
// and fixed pools, driveStream spied, every assertion on what groupStream hands
// to it. Extracted from tool-follow-up-group.test.ts when the false-kill batches
// B/D needed the same world (docs/plans/2026-12-12-orchestrator-false-kills.md).
//
// The logger must stay mocked per test FILE (vi.mock is hoisted per file).

import { vi, expect } from 'vitest';
import { normalizeContext } from '@earendil-works/pi-ai';
import { StreamOrchestrator } from '../../src/stream-orchestrator.ts';
import { toolFollowUpMessages } from './stream-fixtures.ts';

export const GROUPS = {
  dynamic: { method: 'dynamic' },
  planning: { method: 'best', fallback_groups: ['standard'] },
  code_complex: { method: 'best', fallback_groups: ['simple'] },
  standard: { method: 'best', fallback_groups: ['simple'] },
  simple: { method: 'best' },
};

export const POOLS: Record<string, { candidates: string[]; selected: string }> = {
  planning: { candidates: ['claude/opus', 'claude/sonnet'], selected: 'claude/opus' },
  code_complex: { candidates: ['mistral/large', 'mistral/glm'], selected: 'mistral/large' },
  standard: { candidates: ['mistral/glm', 'mistral/small'], selected: 'mistral/glm' },
  simple: {
    candidates: ['openrouter/cheap:free', 'mistral/tiny'],
    selected: 'openrouter/cheap:free',
  },
};

export const turnMessages = [{ role: 'user', content: 'plan the refactor', timestamp: 1 }];
export const followUpMessages = toolFollowUpMessages('plan the refactor');

export function followUpWorld(
  opts: {
    limited?: string[];
    free?: string[];
    pools?: typeof POOLS;
    ctxOverrides?: Record<string, unknown>;
  } = {}
) {
  const pools = { ...POOLS, ...opts.pools };
  const limited = new Set(opts.limited ?? []);
  const breakerOpen = new Set<string>();
  let classification: any = { category: 'planning' };
  const ctx: any = {
    // The request batch of the selection state (unused by these tests).
    selectionBatch: { begin: () => {}, end: () => {}, commit: () => {} },
    cfg: {
      model_groups: GROUPS,
      model_metrics: {},
      providers: { openrouter: { free_models: opts.free ?? [] } },
    },
    cache: {},
    router: { allDiscoveredRefs: () => [], getTopModels: () => ({ models: [] }) },
    lastDynamicModel: '',
    lastClassifiedCategory: undefined,
    escalation: { level: 'standard' },
    sessionCtx: undefined,
    resolve: (name: string) => {
      const p = pools[name];
      return p ? { candidates: [...p.candidates], selected: p.selected } : null;
    },
    extractLastUserPrompt: () => 'plan the refactor',
    extractLastAssistantSnippet: () => '',
    detectHintDirectly: vi.fn(() => null),
    isCompactionTurn: () => false,
    isLimited: (ref: string) => limited.has(ref),
    isBreakerOpen: (ref: string) => breakerOpen.has(ref),
    isLocalProvider: () => false,
    clearLimit: () => {},
    lookupGdp: () => null,
    getGroupForCategory: (category: string) => category,
    classifyPrompt: vi.fn(async () => classification),
    ...(opts.ctxOverrides ?? {}),
  };
  const orch = new StreamOrchestrator(ctx);
  const drive = vi.spyOn(orch, 'driveStream').mockResolvedValue(undefined as never);
  const open = async (
    messages: any[],
    tools?: unknown[]
  ): Promise<{ candidates: string[]; group: string | undefined }> => {
    const before = drive.mock.calls.length;
    orch.groupStream(
      { provider: 'router', id: 'dynamic', api: 'openai-completions' } as any,
      normalizeContext({ messages, ...(tools ? { tools } : {}) } as any),
      undefined
    );
    await vi.waitFor(() => expect(drive.mock.calls.length).toBeGreaterThan(before));
    const a = drive.mock.calls[before] as unknown as any[];
    return { candidates: a[1] as string[], group: a[5] as string | undefined };
  };
  return {
    ctx,
    open,
    classifyPrompt: ctx.classifyPrompt as ReturnType<typeof vi.fn>,
    limit: (ref: string) => limited.add(ref),
    openBreaker: (ref: string) => breakerOpen.add(ref),
    setPool: (name: string, p: { candidates: string[]; selected: string }) => {
      pools[name] = p;
    },
    unlimit: (ref: string) => limited.delete(ref),
    classifyAs: (c: any) => {
      classification = c;
    },
  };
}
