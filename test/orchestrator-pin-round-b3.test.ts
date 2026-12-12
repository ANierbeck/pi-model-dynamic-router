// test/orchestrator-pin-round-b3.test.ts — batch 3 of
// docs/plans/2026-11-24-orchestrator-pin-round.md: the openGroupStream region
// of src/stream-orchestrator.ts (the classification context, the pinned
// content classification, the sub-call guards and the selection batch).
//
// Pinned here:
//   - escalateLowConfidence is on only when the cloud classifier sets
//     escalate_low_confidence to true (#2202, #2203, #2204, #2207)
//   - the compaction window is read only on a compaction turn with a last
//     model, in both directions (#2243)
//   - a pinned turn without a user prompt classifies only the empty prompt and
//     no content behind the pin (#2266)
//   - a router sub-call routes its HINT and never takes the turn model, for a
//     group HINT (#2347) and for a model HINT (#2501)
//   - the dynamic path begins the selection batch before its classification
//     and ends it only after the classification settles (#2586)
//
// Ruled EQUIVALENT in the ledger (not pinned here): #2309 (the model branch
// of the HINT outcome is reached only by a 'model' hint; no code path builds a
// 'tier' hint), #2391 (hintTargetMatches already matches ref === target), and
// #2440/#2442 (the first operand of the model-hint sibling check is `true`
// for a provider-qualified name; a bare name never equals a provider-qualified
// ref, so the second operand is false either way).

import { describe, it, expect, vi } from 'vitest';
import { followUpWorld, GROUPS, POOLS, turnMessages } from './helpers/dynamic-group-world.ts';
import { runAsSubCall } from '../src/subcall-scope.ts';

vi.mock('../src/logger.ts', async (orig) => {
  const actual = await orig<typeof import('../src/logger.ts')>();
  return { ...actual, debugLog: vi.fn(), routerLog: vi.fn(), warnLog: vi.fn(), errorLog: vi.fn() };
});

describe('the cloud classifier escalation flag', () => {
  async function classifierOptsWith(classifier?: Record<string, unknown>) {
    const w = followUpWorld({
      ctxOverrides: {
        cfg: {
          model_groups: GROUPS,
          model_metrics: {},
          providers: {},
          ...(classifier ? { classifier } : {}),
        },
      },
    });
    await w.open(turnMessages);
    return w.classifyPrompt.mock.calls[0][1] as { escalateLowConfidence: boolean };
  }

  it('is off unless the cloud classifier sets escalate_low_confidence', async () => {
    expect((await classifierOptsWith()).escalateLowConfidence).toBe(false);
    expect((await classifierOptsWith({ cloud: { enabled: true } })).escalateLowConfidence).toBe(
      false
    );
  });

  it('is on when the cloud classifier sets escalate_low_confidence to true', async () => {
    const opts = await classifierOptsWith({
      cloud: { enabled: true, escalate_low_confidence: true },
    });
    expect(opts.escalateLowConfidence).toBe(true);
  });
});

describe('the compaction window of the classification context', () => {
  it('is read on a compaction turn with a last model', async () => {
    const getModelContextWindow = vi.fn(() => 64000);
    const w = followUpWorld({
      ctxOverrides: {
        isCompactionTurn: () => true,
        lastDynamicModel: 'prov/last',
        getModelContextWindow,
      },
    });
    await w.open(turnMessages);
    const context = w.classifyPrompt.mock.calls[0][1].context;
    expect(context.isCompaction).toBe(true);
    expect(context.lastModelContextWindow).toBe(64000);
    expect(getModelContextWindow).toHaveBeenCalledWith('prov/last');
  });

  it('is not read on an ordinary turn, even with a last model', async () => {
    const getModelContextWindow = vi.fn(() => 64000);
    const w = followUpWorld({
      ctxOverrides: {
        isCompactionTurn: () => false,
        lastDynamicModel: 'prov/last',
        getModelContextWindow,
      },
    });
    await w.open(turnMessages);
    expect(w.classifyPrompt.mock.calls[0][1].context.lastModelContextWindow).toBeNull();
    expect(getModelContextWindow).not.toHaveBeenCalled();
  });

  it('is not read on a compaction turn without a last model', async () => {
    const getModelContextWindow = vi.fn(() => 64000);
    const w = followUpWorld({
      ctxOverrides: {
        isCompactionTurn: () => true,
        lastDynamicModel: '',
        getModelContextWindow,
      },
    });
    await w.open(turnMessages);
    expect(w.classifyPrompt.mock.calls[0][1].context.lastModelContextWindow).toBeNull();
    expect(getModelContextWindow).not.toHaveBeenCalled();
  });
});

describe('a pinned turn without a user prompt', () => {
  it('classifies only the empty prompt, not the message text, and no content behind the pin', async () => {
    const w = followUpWorld({ ctxOverrides: { extractLastUserPrompt: () => undefined } });
    w.classifyAs({ hintType: 'model', hintTarget: 'paid', origin: 'user', reason: 'pin' });
    await w.open(turnMessages);
    expect(w.classifyPrompt).toHaveBeenCalledTimes(1);
    expect(w.classifyPrompt.mock.calls[0][0]).toBe('');
  });
});

describe('a router sub-call does not take the turn model', () => {
  it('a group HINT inside a sub-call routes to its group and leaves the turn model alone', async () => {
    const w = followUpWorld({ ctxOverrides: { lastDynamicModel: 'keep/me' } });
    w.classifyAs({ hintType: 'group', hintTarget: 'planning', origin: 'user', reason: 'hint' });
    const { candidates } = await runAsSubCall(() => w.open(turnMessages));
    // planning, then its fallback group standard (GROUPS.planning.fallback_groups)
    expect(candidates).toEqual([...POOLS.planning.candidates, ...POOLS.standard.candidates]);
    expect(w.ctx.lastDynamicModel).toBe('keep/me');
  });

  it('a model HINT inside a sub-call routes to its model and leaves the turn model alone', async () => {
    const w = followUpWorld({
      ctxOverrides: {
        lastDynamicModel: 'keep/me',
        lookupGdp: () => 0,
        router: {
          allDiscoveredRefs: () => ['prov/paid'],
          getTopModels: () => ({ models: [] }),
        },
      },
    });
    w.classifyAs({ hintType: 'model', hintTarget: 'paid', origin: 'user', reason: 'hint' });
    const { candidates } = await runAsSubCall(() => w.open(turnMessages));
    expect(candidates[0]).toBe('prov/paid');
    expect(w.ctx.lastDynamicModel).toBe('keep/me');
  });
});

describe('the dynamic path brackets its work with the selection batch', () => {
  it('begins before the classification and ends only after it settles', async () => {
    const events: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const w = followUpWorld({
      ctxOverrides: {
        selectionBatch: {
          begin: () => events.push('begin'),
          end: () => events.push('end'),
          commit: vi.fn(),
        },
        classifyPrompt: vi.fn(async () => {
          events.push('classify');
          await gate;
          return { category: 'planning' };
        }),
      },
    });
    const opened = w.open(turnMessages);
    await vi.waitFor(() => expect(events).toEqual(['begin', 'classify']));
    // The batch stays open while the classification is pending.
    expect(events).not.toContain('end');
    release();
    await opened;
    await vi.waitFor(() => expect(events).toEqual(['begin', 'classify', 'end']));
  });
});
