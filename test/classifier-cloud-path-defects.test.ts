// Regression tests for defects found while reading the classification path
// (classifier decision-log plan, 2026-10-08). The cloud chain is the path
// that actually runs (cloud-first since 2026-09-27), yet:
//
//   D1  MIN_CONFIDENCE gated only the local Ollama path — a cloud reply with
//       confidence 0.2 was trusted as-is.
//   D2  A cloud reply with an invalid category was skipped without a trace
//       (the local path warns); the skip is now visible.
//   D5  tryCloud never wrote the classification cache, so identical prompts
//       (subagent fan-out) re-ran the whole chain; and the local path cached
//       results derived from the previous turn's category (stale across
//       contexts).
//
// Every test uses a UNIQUE prompt (module-level classification cache).

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PROBE_SIGNATURE } from '../src/classifier-cloud-probe.ts';
import {
  UNHEALTHY_AT,
  failureStreak,
  isClassifierUnhealthy,
  recordModelFailure,
} from '../src/model-health.ts';
import { classifyPrompt } from '../src/content-classifier.ts';
import type { Config, Cache } from '../src/types.ts';
import { callOllama, isOllamaAvailable } from '../src/ollama-utils.ts';
import { localModelCache } from './helpers/local-model-cache.ts';
import * as logger from '../src/logger.ts';

vi.mock('../src/ollama-utils.ts', async (importOriginal) =>
  (await import('./helpers/ollama-mock.ts')).ollamaMockPatched(await importOriginal())
);

vi.mock('../src/logger.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/logger.ts')>();
  return { ...actual, warnLog: vi.fn(actual.warnLog) };
});

const cfg: Config = { providers: {}, model_groups: {}, model_metrics: {} };
const cloudCache = (...refs: string[]): Cache =>
  ({ classifier_cloud_models: refs, classifier_cloud_probe_sig: PROBE_SIGNATURE }) as Cache;

const textReply = (obj: Record<string, unknown>) => ({
  content: [{ type: 'text', text: JSON.stringify(obj) }],
  stopReason: 'stop',
});

function cloudOpts(
  refs: string[],
  replies: Array<Record<string, unknown>>,
  extra: Record<string, unknown> = {}
) {
  let i = 0;
  const completeSimple = vi.fn(async () => textReply(replies[Math.min(i++, replies.length - 1)]!));
  return {
    completeSimple,
    opts: {
      cfg,
      cache: cloudCache(...refs),
      allowCloudChain: true,
      completeSimple,
      findModel: (ref: string) => ({
        provider: ref.split('/')[0],
        id: ref.split('/').slice(1).join('/'),
      }),
      ...extra,
    } as any,
  };
}

describe('D1 — confidence gate on the cloud path', () => {
  it('a low-confidence cloud reply inherits the previous category', async () => {
    const { opts } = cloudOpts(
      ['p/m1'],
      [{ category: 'design', reason: 'unsure', confidence: 0.3 }],
      {
        context: { lastCategory: 'code_complex' },
      }
    );
    const r = await classifyPrompt('d1 low confidence inherits previous category please', opts);
    expect(r).toMatchObject({ category: 'code_complex', confidence: 0.3 });
    expect((r as any).reason).toContain('Low confidence');
    expect((r as any).reason).toContain('prior context');
  });

  it('a low-confidence cloud reply without a previous category falls back', async () => {
    const { opts } = cloudOpts(
      ['p/m1'],
      [{ category: 'design', reason: 'unsure', confidence: 0.1 }]
    );
    const r = await classifyPrompt('d1 low confidence without any prior context at all', opts);
    expect(r).toMatchObject({ category: 'continue', confidence: 0.1 });
    expect((r as any).reason).toContain('falling back');
  });

  it('confidence exactly at the threshold (0.5) is trusted', async () => {
    const { opts } = cloudOpts(
      ['p/m1'],
      [{ category: 'design', reason: 'borderline', confidence: 0.5 }],
      {
        context: { lastCategory: 'code_complex' },
      }
    );
    const r = await classifyPrompt('d1 boundary confidence exactly at threshold stays', opts);
    expect(r).toMatchObject({ category: 'design', confidence: 0.5 });
  });

  it('a reply without a confidence field is trusted (the field is optional)', async () => {
    const { opts } = cloudOpts(
      ['p/m1'],
      [{ category: 'planning', reason: 'no confidence given' }],
      {
        context: { lastCategory: 'code_complex' },
      }
    );
    const r = await classifyPrompt('d1 missing confidence field is not a low confidence', opts);
    expect(r).toMatchObject({ category: 'planning' });
  });

  it('a low-confidence HINT conversion is never gated (hints carry confidence 1.0 by contract)', async () => {
    const { opts } = cloudOpts(
      ['p/m1'],
      [{ category: 'hint:group:tactical', reason: 'user asked', confidence: 0.2 }]
    );
    const r = await classifyPrompt('d1 please HINT: group tactical for this one', opts);
    expect(r).toMatchObject({ hintType: 'group', hintTarget: 'tactical' });
  });
});

describe('D2 — an invalid cloud category is visible, then the chain moves on', () => {
  beforeEach(() => vi.mocked(logger.warnLog).mockClear());

  it('warns about the invalid category and still uses the next candidate', async () => {
    const { opts, completeSimple } = cloudOpts(
      ['p/bad', 'p/good'],
      [
        { category: 'banana', reason: 'made up category', confidence: 0.9 },
        { category: 'standard', reason: 'sane', confidence: 0.9 },
      ]
    );
    const r = await classifyPrompt('d2 invalid category from the first cloud candidate', opts);
    expect(r).toMatchObject({ category: 'standard' });
    expect(completeSimple).toHaveBeenCalledTimes(2);
    const warned = vi.mocked(logger.warnLog).mock.calls.map((c) => String(c[0]));
    expect(warned.some((m) => m.includes('p/bad') && m.includes('banana'))).toBe(true);
  });
});

describe('D5 — classification cache', () => {
  beforeEach(() => {
    vi.mocked(isOllamaAvailable).mockResolvedValue(true);
  });

  it('an identical prompt is served from the cache after a cloud classification', async () => {
    const { opts, completeSimple } = cloudOpts(
      ['p/m1'],
      [{ category: 'simple', reason: 'ok', confidence: 0.9 }]
    );
    const prompt = 'd5 identical prompt repeated by a subagent fan-out';
    const first = await classifyPrompt(prompt, opts);
    const second = await classifyPrompt(prompt, opts);
    expect(second).toEqual(first);
    expect(completeSimple).toHaveBeenCalledTimes(1);
  });

  it('a cloud result derived from the previous category is NOT cached (context-dependent)', async () => {
    const prompt = 'd5 gated cloud result must not leak across contexts';
    const a = cloudOpts(['p/m1'], [{ category: 'design', reason: 'unsure', confidence: 0.2 }], {
      context: { lastCategory: 'code_complex' },
    });
    const first = await classifyPrompt(prompt, a.opts);
    expect(first).toMatchObject({ category: 'code_complex' });
    const b = cloudOpts(['p/m1'], [{ category: 'design', reason: 'unsure', confidence: 0.2 }], {
      context: { lastCategory: 'standard' },
    });
    const second = await classifyPrompt(prompt, b.opts);
    expect(second).toMatchObject({ category: 'standard' });
    expect(b.completeSimple).toHaveBeenCalledTimes(1);
  });

  it('a gated cloud result that fell back (no previous category) is NOT cached either', async () => {
    const prompt = 'd5 gated fallback must not poison a later conversation that has context';
    const a = cloudOpts(['p/m1'], [{ category: 'design', reason: 'unsure', confidence: 0.2 }]);
    expect(await classifyPrompt(prompt, a.opts)).toMatchObject({ category: 'continue' });
    const b = cloudOpts(['p/m1'], [{ category: 'design', reason: 'now sure', confidence: 0.9 }]);
    expect(await classifyPrompt(prompt, b.opts)).toMatchObject({ category: 'design' });
    expect(b.completeSimple).toHaveBeenCalledTimes(1);
  });

  it('a local result derived from the previous category is NOT cached either', async () => {
    const prompt = 'd5 gated local result must not leak across contexts either';
    vi.mocked(callOllama).mockResolvedValue(
      JSON.stringify({ category: 'design', reason: 'unsure', confidence: 0.2 })
    );
    const base = { cache: localModelCache('foo:3b'), cfg };
    const first = await classifyPrompt(prompt, {
      ...base,
      context: { lastCategory: 'code_complex' },
    });
    expect(first).toMatchObject({ category: 'code_complex' });
    const second = await classifyPrompt(prompt, { ...base, context: { lastCategory: 'standard' } });
    expect(second).toMatchObject({ category: 'standard' });
  });
});

// D6 (2.0.1, docs/research/2026-12-03-patch-candidates.md, C2/C3). Live
// evidence 2026-12-03: the scan-time probe saw a registry that predates Pi's
// background OpenRouter refresh, skipped newly listed free models and cached an
// EMPTY verified list. The runtime chain then ran in `discovered` mode (the
// "lazy probe") and retried the models that never work on EVERY classification:
// `scaledown/toolcall:free` answered HTTP 400 21 times, `recursive/flint-*`
// timed out at 15 s several times in a row. The probe feeds such failures into
// model-health; the chain never did. Contract: in the lazy (`discovered` /
// `static-free`) modes a candidate that fails UNHEALTHY_AT times in a row is
// skipped by the next classification and a success resets its streak. Probed,
// user-configured and pinned lists are unchanged.

const d6Model = { id: 'm', provider: 'prov' };
const d6Answer = {
  content: [
    {
      type: 'text',
      text: JSON.stringify({ category: 'simple', reason: 'from the good one', confidence: 0.9 }),
    },
  ],
  stopReason: 'stop',
};
const http400 = {
  content: [],
  stopReason: 'error',
  errorMessage: '400: {"message":"The model requires a non-empty \'tools\' array"}',
};

/** A cache with two discoverable $0 candidates and NO probe result (lazy mode). */
const d6LazyCache = (): any => ({
  available_models: [
    { provider: 'prov', id: 'bad-model', cost_per_m: 0 },
    { provider: 'prov', id: 'good-model', cost_per_m: 0 },
  ],
});

/** Routes by model id: `bad-model` runs `onBad`, everything else answers. */
const d6Router = (onBad: () => unknown) =>
  vi.fn().mockImplementation((model: { id: string }) => {
    return model.id === 'bad-model' ? onBad() : Promise.resolve(d6Answer);
  });
const d6FindByRef = (ref: string) => {
  const id = ref.slice(ref.indexOf('/') + 1);
  return { ...d6Model, id };
};
const d6Calls = (fn: ReturnType<typeof vi.fn>, id: string): number =>
  fn.mock.calls.filter((c) => (c[0] as { id: string }).id === id).length;

const d6Classify = (prompt: string, extra: Record<string, unknown>) =>
  classifyPrompt(prompt, {
    allowCloudChain: true,
    cfg: {} as any,
    findModel: d6FindByRef,
    cloudTimeoutMs: 30,
    ...extra,
  } as any);

describe('cloud chain: a candidate that never works is not retried forever', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isOllamaAvailable).mockResolvedValue(false);
  });

  it('skips a discovered candidate after UNHEALTHY_AT consecutive provider errors', async () => {
    const cache = d6LazyCache();
    const completeSimple = d6Router(() => Promise.resolve(http400));
    for (let i = 0; i < UNHEALTHY_AT + 3; i++) {
      const r = await d6Classify(`provider-error run ${i} with distinct text`, {
        cache,
        completeSimple,
      });
      expect(r).toMatchObject({ reason: 'from the good one' });
    }
    // Tried until it was known bad, then never again.
    expect(d6Calls(completeSimple, 'bad-model')).toBe(UNHEALTHY_AT);
    expect(d6Calls(completeSimple, 'good-model')).toBe(UNHEALTHY_AT + 3);
  });

  it('counts a timeout as a failure too', async () => {
    const cache = d6LazyCache();
    const completeSimple = d6Router(() => new Promise(() => {})); // hangs
    for (let i = 0; i < UNHEALTHY_AT + 2; i++) {
      await d6Classify(`timeout run ${i} with distinct text`, { cache, completeSimple });
    }
    expect(d6Calls(completeSimple, 'bad-model')).toBe(UNHEALTHY_AT);
  });

  it('a success resets the streak (fail, ok, fail does not make it unhealthy)', async () => {
    const cache = d6LazyCache();
    let n = 0;
    // bad-model alternates: fail, answer, fail, answer, ... — never 2 in a row.
    const completeSimple = d6Router(() => Promise.resolve(n++ % 2 === 0 ? http400 : d6Answer));
    for (let i = 0; i < 6; i++) {
      await d6Classify(`alternating run ${i} with distinct text`, { cache, completeSimple });
    }
    // Tried in EVERY run: its streak never reaches UNHEALTHY_AT. Without the
    // reset on success the second failure (run 3) would already skip it.
    expect(d6Calls(completeSimple, 'bad-model')).toBe(6);
  });

  // PR #229 review (Sourcery): classifier outcomes must not move the ROUTING
  // health that Router.resolve() reads. A model can be a poor classifier (it
  // needs tools, it is slow) and a fine chat model, or the other way round.
  it('keeps classifier health apart from routing health', async () => {
    const cache = d6LazyCache();
    recordModelFailure(cache, 'prov/good-model'); // one routing failure on record
    const completeSimple = d6Router(() => Promise.resolve(http400));
    for (let i = 0; i < UNHEALTHY_AT + 1; i++) {
      await d6Classify(`separate-store run ${i} with distinct text`, { cache, completeSimple });
    }
    expect(isClassifierUnhealthy(cache, 'prov/bad-model')).toBe(true); // it learned ...
    expect(failureStreak(cache, 'prov/bad-model')).toBe(0); // ... but routing never heard of it
    // A classifier success must not wipe the routing failure streak either.
    expect(failureStreak(cache, 'prov/good-model')).toBe(1);
  });

  it('does not count a rate limit (429) against the candidate', async () => {
    const cache = d6LazyCache();
    const http429 = {
      content: [],
      stopReason: 'error',
      errorMessage: '429: {"message":"Provider returned error","code":429}',
    };
    const completeSimple = d6Router(() => Promise.resolve(http429));
    for (let i = 0; i < UNHEALTHY_AT + 2; i++) {
      await d6Classify(`rate-limit run ${i} with distinct text`, { cache, completeSimple });
    }
    // A quota that resets in minutes is not a dead model: tried every time.
    expect(d6Calls(completeSimple, 'bad-model')).toBe(UNHEALTHY_AT + 2);
  });

  it('never filters the chain down to nothing', async () => {
    const cache = d6LazyCache();
    const completeSimple = vi.fn().mockResolvedValue(http400); // EVERY candidate is dead
    for (let i = 0; i < UNHEALTHY_AT + 2; i++) {
      await d6Classify(`all-dead run ${i} with distinct text`, { cache, completeSimple });
    }
    // Once both are known bad the list is kept whole rather than emptied, so
    // the chain still tries (a total silent outage is worse than a retry).
    expect(completeSimple).toHaveBeenCalledTimes(2 * (UNHEALTHY_AT + 2));
  });

  it('a completion that resolves to nothing is the host seam, not the model', async () => {
    const cache = d6LazyCache();
    const completeSimple = d6Router(() => Promise.resolve(undefined)); // host seam missing
    for (let i = 0; i < UNHEALTHY_AT + 2; i++) {
      await d6Classify(`no-completion run ${i} with distinct text`, { cache, completeSimple });
    }
    // The reach-through resolving undefined means the host seam is missing —
    // a router-side condition of the same class as the programming TypeError,
    // so the model is not blamed and stays a candidate (release review 2026-12-03).
    expect(d6Calls(completeSimple, 'bad-model')).toBe(UNHEALTHY_AT + 2);
  });

  it('a dropped connection (TypeError: fetch failed) counts, a programming TypeError does not', async () => {
    const transport = d6LazyCache();
    const dropped = d6Router(() => Promise.reject(new TypeError('fetch failed')));
    for (let i = 0; i < UNHEALTHY_AT + 2; i++) {
      await d6Classify(`transport run ${i} with distinct text`, {
        cache: transport,
        completeSimple: dropped,
      });
    }
    expect(d6Calls(dropped, 'bad-model')).toBe(UNHEALTHY_AT);

    const ours = d6LazyCache();
    const bug = d6Router(() =>
      Promise.reject(new TypeError("Cannot read properties of undefined (reading 'streamSimple')"))
    );
    for (let i = 0; i < UNHEALTHY_AT + 2; i++) {
      await d6Classify(`router-bug run ${i} with distinct text`, {
        cache: ours,
        completeSimple: bug,
      });
    }
    expect(d6Calls(bug, 'bad-model')).toBe(UNHEALTHY_AT + 2); // the model is not blamed
  });

  it('skips an unhealthy configured free model in the static-free tier too', async () => {
    // No scan data at all: the chain falls to the configured free_models list.
    const cache = {} as any;
    const cfg = {
      providers: { prov: { free_models: ['prov/bad-model', 'prov/good-model'] } },
    } as any;
    const completeSimple = d6Router(() => Promise.resolve(http400));
    for (let i = 0; i < UNHEALTHY_AT + 2; i++) {
      await d6Classify(`static-free run ${i} with distinct text`, { cache, cfg, completeSimple });
    }
    expect(d6Calls(completeSimple, 'bad-model')).toBe(UNHEALTHY_AT);
    expect(d6Calls(completeSimple, 'good-model')).toBe(UNHEALTHY_AT + 2);
  });

  it('leaves a probed list alone (the probe already owns its health)', async () => {
    const cache = {
      classifier_cloud_models: ['prov/bad-model', 'prov/good-model'],
      classifier_cloud_probe_sig: PROBE_SIGNATURE,
    } as any;
    const completeSimple = d6Router(() => Promise.resolve(http400));
    for (let i = 0; i < UNHEALTHY_AT + 2; i++) {
      await d6Classify(`probed run ${i} with distinct text`, { cache, completeSimple });
    }
    expect(d6Calls(completeSimple, 'bad-model')).toBe(UNHEALTHY_AT + 2);
    expect(isClassifierUnhealthy(cache, 'prov/bad-model')).toBe(false); // health store untouched
  });

  it('leaves a user-configured list alone (the user decides which models may see prompts)', async () => {
    const cache = d6LazyCache();
    const completeSimple = d6Router(() => Promise.resolve(http400));
    for (let i = 0; i < UNHEALTHY_AT + 2; i++) {
      await d6Classify(`configured run ${i} with distinct text`, {
        cache,
        completeSimple,
        cloudCandidates: ['prov/bad-model', 'prov/good-model'],
      });
    }
    expect(d6Calls(completeSimple, 'bad-model')).toBe(UNHEALTHY_AT + 2);
    expect(isClassifierUnhealthy(cache, 'prov/bad-model')).toBe(false); // health store untouched
  });
});
