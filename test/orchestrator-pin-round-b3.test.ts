// test/orchestrator-pin-round-b3.test.ts — batch 3 of
// docs/plans/2026-11-24-orchestrator-pin-round.md: the openGroupStream region
// of src/stream-orchestrator.ts (the classification context, the pinned
// content classification, the sub-call guards and the selection batch).
//
// Pinned here:
//   - escalateLowConfidence is on only when the cloud classifier sets
//     escalate_low_confidence to true (#2202, #2203, #2204, #2207)
//   - the compaction window is read only on a compaction turn with a last
//     model (#2243)
//   - a pinned turn with no user prompt classifies no content (#2266)
//   - a router sub-call never takes the turn model, for a group HINT (#2347)
//     and for a model HINT (#2501)
//   - the dynamic path ends the selection batch it began (#2586)
//
// Ruled EQUIVALENT in the ledger (not pinned here): #2309 (the model branch
// of the HINT outcome is reached only by a 'model' hint; no code path builds a
// 'tier' hint), #2391 (hintTargetMatches already matches ref === target), and
// #2440/#2442 (the first operand of the model-hint sibling check is `true`
// for a provider-qualified name; a bare name never equals a provider-qualified
// ref, so the second operand is false either way).

import { describe, it, expect, vi } from 'vitest';
import { followUpWorld, GROUPS, turnMessages } from './helpers/dynamic-group-world.ts';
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
  it('is read only on a compaction turn with a last model', async () => {
    const w = followUpWorld({
      ctxOverrides: {
        isCompactionTurn: () => true,
        lastDynamicModel: 'prov/last',
        getModelContextWindow: vi.fn(() => 64000),
      },
    });
    await w.open(turnMessages);
    const context = w.classifyPrompt.mock.calls[0][1].context;
    expect(context.isCompaction).toBe(true);
    expect(context.lastModelContextWindow).toBe(64000);
  });
});

describe('a pinned turn without a user prompt', () => {
  it('classifies no content behind the pin', async () => {
    const w = followUpWorld({ ctxOverrides: { extractLastUserPrompt: () => undefined } });
    w.classifyAs({ hintType: 'model', hintTarget: 'paid', origin: 'user', reason: 'pin' });
    await w.open(turnMessages);
    expect(w.classifyPrompt).toHaveBeenCalledTimes(1);
  });
});

describe('a router sub-call does not take the turn model', () => {
  it('a group HINT inside a sub-call leaves the turn model alone', async () => {
    const w = followUpWorld({ ctxOverrides: { lastDynamicModel: 'keep/me' } });
    w.classifyAs({ hintType: 'group', hintTarget: 'planning', origin: 'user', reason: 'hint' });
    await runAsSubCall(() => w.open(turnMessages));
    expect(w.ctx.lastDynamicModel).toBe('keep/me');
  });

  it('a model HINT inside a sub-call leaves the turn model alone', async () => {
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
    await runAsSubCall(() => w.open(turnMessages));
    expect(w.ctx.lastDynamicModel).toBe('keep/me');
  });
});

describe('the dynamic path ends the selection batch it began', () => {
  it('ends the batch once', async () => {
    const end = vi.fn();
    const w = followUpWorld({
      ctxOverrides: { selectionBatch: { begin: vi.fn(), end, commit: vi.fn() } },
    });
    await w.open(turnMessages);
    await vi.waitFor(() => expect(end).toHaveBeenCalledTimes(1));
  });
});
