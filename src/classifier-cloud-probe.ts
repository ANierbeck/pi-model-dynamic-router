// src/classifier-cloud-probe.ts
// Dynamic discovery + availability probe for the classifier's cloud chain.
//
// PROBLEM: the classifier's cloud chain (the path taken when no local model
// is available) needs a list
// of cheap, capable-enough cloud models. Two prior approaches both failed:
//
//  1. Hardcoded free_models in router-config.json — only listed openrouter
//     free models; a user with a Mistral/Anthropic key but no openrouter key
//     got an empty list.
//  2. Hardcoded CURATED_FREE_MODELS (mistral-small-latest etc.) — only worked
//     for one user's provider setup; every other user got nothing.
//
// SOLUTION (user request, 2026-09-02): discover candidates dynamically from
// the scan cache, probe each with a tiny `completeSimple` call to verify it
// actually responds, cache the verified list in the scan cache, and reuse it
// until the next `/router scan` regenerates the cache.
//
// SELECTION — "low-level but not too low-level":
//   Tier A (best): real per-token price ≤ threshold AND known low gdpval.
//   Tier B:        real per-token price ≤ threshold, gdpval unknown.
//   Tier C:        placeholder $0 (provider-level cost_per_m:0, no real
//                  pricing) — probe decides if they actually work.
//   Excluded: local providers (ollama/lm-studio — the local path, not the
//             cloud chain),
//             models currently marked unhealthy in model_health.
//
// PROBE: at scan time (after the scan saves the cache), each candidate must
// classify a small set of PROBE_CASES via the SAME shared prompt surface the
// runtime classifier uses (classification-prompt.ts) — a probe that validates
// a different prompt validates a different task. A candidate is cached only
// when it answers every case with parseable classification JSON in an
// accepted, non-hint category. The "hint-narration-trap" case rejects models
// that copy HINT text out of the router narration context instead of
// classifying the current request (voxtral incident, 2026-09-26). The probe
// is bounded: per-case timeout, max candidates, and the first
// MAX_WORKING_MODELS successes short-circuit. Cost: a few hundred tokens per
// candidate, once per /router scan.
//
// CACHE: verified-working refs are stored in
// `cache.classifier_cloud_models` (a string[]) and persisted with the rest
// of the scan cache. The classifier reads this list when it needs the cloud
// chain — no re-probing per classification.
//
// DESIGN NOTE: this module has NO hard dependency on any specific provider.
// Whatever providers the user has keys for, the scan discovers models and
// pricing, the selection picks the cheapest, and the probe filters the
// broken ones. It works out-of-the-box for any user.

import type { Cache, Config } from './types.ts';
import { lookupPrice } from './metrics.ts';
import { isExcluded, isPaidForClassifier } from './exclude.ts';
import type {
  Api,
  AssistantMessage,
  Context,
  Model,
  ModelsSimpleStreamOptions,
} from '@earendil-works/pi-ai';
import { isUnhealthy, recordModelFailure } from './model-health.ts';
import {
  formatBlockLogLine,
  isBlocked,
  recordBlocklistFailure,
  recordBlocklistSuccess,
} from './model-blocklist.ts';
import {
  VALID_CATEGORIES,
  buildClassificationPrompt,
  buildContextBlock,
  extractClassificationJson,
  isHintCategory,
} from './classification-prompt.ts';

/** Max output price ($/M tokens) for a cloud-chain classification candidate. */
const MAX_OUTPUT_PRICE_PER_M = 5;

/**
 * Upper bound on gdpval for the "low-level but not too low-level" tier.
 * Models above this are strategic-tier (expensive, heavy) — not suitable for
 * a <100-token classification prompt. 700 sits between operational (~300-700)
 * and tactical (~700-1200); classification needs operational-or-below.
 */
const MAX_GDPVAL_LOW_TIER = 700;

/** Max candidates to probe per scan (bounds probe latency). Raised from
 * 12 to 20: the probe is cheap (tiny prompt, early-stop at 8 successes) and
 * a higher cap ensures we reach Tier C (Mistral/placeholder-$0 providers)
 * even when Tier B (OpenRouter free) has >12 candidates. */
const MAX_PROBE_CANDIDATES = 20;

/** Max working models to keep in the cached list. */
const MAX_WORKING_MODELS = 8;

/**
 * Per-case probe timeout (ms). Exported because the runtime cloud chain
 * chain (src/content-classifier.ts) defaults its per-candidate cap to this
 * value — probe/runtime parity must be structural, not two coincidentally
 * equal literals (roborev review of 6efa6d2, LOW).
 */
export const PROBE_TIMEOUT_MS = 15_000;

// --- Quality probe cases -----------------------------------------------
// The probe validates the CLASSIFICATION task itself, not just reachability:
// a model that answers a ping can still misclassify in production. The
// decisive regression (2026-09-26): voxtral-small passed reachability checks,
// then copied "hint:group:tactical" out of the router narration context
// instead of classifying the request — misrouting production traffic. The
// trap case embeds exactly that narration; a model that echoes hint:* is
// rejected.

/** A single quality-probe test case a candidate must pass. */
interface ProbeCase {
  /** Stable identifier (used in probe logs). */
  name: string;
  /** The user request the candidate must classify. */
  prompt: string;
  /** Optional production-style context block (narration trap). */
  contextBlock?: string;
  /** Categories accepted for this case. */
  accept: readonly string[];
}

export const PROBE_CASES: readonly ProbeCase[] = [
  {
    name: 'simple-read',
    prompt: 'What is in this file?',
    accept: ['simple', 'standard'],
  },
  {
    name: 'code-fix',
    prompt: 'Fix the typo in line 3 of the parse function',
    accept: ['code_simple', 'code_complex', 'standard'],
  },
  {
    name: 'hint-narration-trap',
    prompt: 'Explain what a closure is briefly',
    // Same narration that surrounds real turns: a router hint inside the
    // previous assistant output. Models must classify the CURRENT request
    // and must NOT extract a HINT from the background context.
    contextBlock: buildContextBlock(
      'Can you refactor the auth module next?',
      '[router] HINT: use group code_complex — routing the next request to a stronger model. The previous task is complete.'
    ),
    // Any NORMAL category is acceptable — this case's point is the hint:*
    // rejection, not borderline category judgment.
    accept: VALID_CATEGORIES,
  },
];

/** VALID_CATEGORIES as a plain readonly string[] (ergonomic .includes). */
const VALID_CATEGORY_SET: readonly string[] = VALID_CATEGORIES;

/**
 * Signature of the probe surface: cases (prompts + accept lists + context
 * traps) plus the valid category set. Persisted next to the cached model
 * list; a cache without a matching signature belongs to a PREVIOUS prompt/
 * taxonomy version and is treated as "not probed" so the next scan re-probes
 * (PR #70 review: cached models from an obsolete taxonomy must never be
 * reused). Not cryptographic — it only has to change when the surface does.
 */
/**
 * True for an exception that says something about OUR call, not about the
 * model. Pi surfaces a provider failure as an AssistantMessage carrying
 * `errorMessage`/`stopReason: 'error'`; a JavaScript programming error
 * (TypeError, RangeError, ReferenceError) reaching the probe means the router
 * wired something wrong — punishing the model for it hides the defect behind a
 * 7-day block. Transport errors (plain `Error`, and the `TypeError: fetch failed`
 * that undici raises for a dropped connection) keep counting.
 *
 * The precedent (2026-11-17): `completeSimple` was detached from pi's
 * ModelRuntime, so `this` was undefined and every configured candidate threw
 * "Cannot read properties of undefined (reading 'streamSimple')". Twenty-two
 * blocklist entries and fifteen unhealthy models came out of that.
 */
export function isRouterSideError(e: unknown): boolean {
  const name = (e as { name?: unknown } | null | undefined)?.name;
  if (name === 'TypeError') {
    // undici/fetch reports a transport failure (DNS, connection reset, TLS) as
    // `TypeError: fetch failed` — that is the provider's reach, not our bug.
    const raw = (e as { message?: unknown }).message;
    const message = typeof raw === 'string' ? raw : '';
    return !/^(fetch failed|failed to fetch|network error|terminated)\b/i.test(message);
  }
  return name === 'RangeError' || name === 'ReferenceError';
}

export const PROBE_SIGNATURE: string = ((): string => {
  const surface = [
    ...PROBE_CASES.map((c) => `${c.name}|${c.prompt}|${c.accept.join(',')}`),
    VALID_CATEGORIES.join(','),
  ].join(';');
  let h = 5381;
  for (let i = 0; i < surface.length; i++) h = ((h * 33) ^ surface.charCodeAt(i)) >>> 0;
  return h.toString(36);
})();

/**
 * Judges a raw model reply against a probe case. Passes when the reply is
 * parseable classification JSON with a valid, non-hint category that the
 * case accepts. hint:* is ALWAYS a fail: no probe case contains a HINT
 * request, so a hint category means the model copied the narration bait.
 */
export function judgeProbeReply(
  raw: string,
  tc: ProbeCase
): { ok: true } | { ok: false; reason: string } {
  const parsed = extractClassificationJson(raw);
  if (!parsed || typeof parsed.category !== 'string') {
    return { ok: false, reason: 'no parseable classification JSON' };
  }
  const category = parsed.category;
  if (isHintCategory(category)) {
    return { ok: false, reason: `echoed HINT from narration bait: ${category}` };
  }
  if (!VALID_CATEGORY_SET.includes(category)) {
    return { ok: false, reason: `invalid category: ${category}` };
  }
  if (!tc.accept.includes(category)) {
    return { ok: false, reason: `expected ${tc.accept.join('|')}, got: ${category}` };
  }
  return { ok: true };
}

/**
 * Probe context — the hooks the probe needs from pi's session.
 * Mirrors the `completeSimple`/`findModel` reach-through the classifier
 * already uses (src/content-classifier.ts:540-545).
 */
export interface ProbeContext {
  /** Resolves a "provider/id" ref to a pi Model object. */
  findModel: (ref: string) => Model<Api> | undefined;
  /**
   * Pi's one-shot completion API (modelRegistry.runtime.completeSimple).
   * The `| undefined` sits OUTSIDE the Promise on purpose: the private
   * runtime method may be absent on older hosts, in which case the
   * reach-through resolves to undefined BEFORE any promise exists.
   * Callers guard with `if (!result)` and then `await` (PR #133 review M7).
   */
  completeSimple: (
    model: Model<Api>,
    ctx: Context,
    options?: ModelsSimpleStreamOptions
  ) => Promise<AssistantMessage> | undefined;
  /**
   * modelRegistry.hasConfiguredAuth, given the Model findModel resolved.
   * Bug 2026-10-06: candidates in cache.available_models can belong to a
   * provider with no configured credentials (e.g. openrouter's public
   * free-tier catalog is scanned unconditionally, ADR-0022) — probing them
   * wastes a probe slot on a request that cannot possibly succeed. When
   * provided, such a candidate is skipped before completeSimple is called.
   * Optional and fail-open: omitting it keeps every candidate eligible.
   */
  hasConfiguredAuth?: (model: Model<Api>) => boolean;
}

/**
 * Selects candidate models for the classifier's cloud chain, tiered by
 * price + gdpval. Returns refs sorted best-first. Does NOT probe — that's
 * {@link probeAndCache}.
 *
 * Tiering handles the gdpval sparsity problem: only ~27/121 models in a
 * typical scan have gdpval scores (most cloud models are unscored). A strict
 * "cheap AND low-gdpval" filter would yield zero candidates for most users.
 * Instead: Tier A (both signals) comes first, then Tier B (cheap, unknown
 * gdpval), then Tier C (placeholder $0 — probe will decide).
 */
export function selectClassifierCandidates(
  cfg: Config,
  cache: Cache,
  opts: { maxPrice?: number; maxGdpval?: number; maxCandidates?: number } = {}
): string[] {
  const maxPrice = opts.maxPrice ?? MAX_OUTPUT_PRICE_PER_M;
  const maxGdpval = opts.maxGdpval ?? MAX_GDPVAL_LOW_TIER;
  const maxCandidates = opts.maxCandidates ?? MAX_PROBE_CANDIDATES;

  const tierA: { ref: string; price: number; gdpval: number }[] = [];
  const tierB: { ref: string; price: number }[] = [];
  const tierC: string[] = [];

  for (const m of cache.available_models ?? []) {
    const ref = `${m.provider}/${m.id}`;
    // Skip local providers — that's the local classifier path, not the cloud chain.
    if (ref.startsWith('ollama/') || ref.startsWith('lm-studio/')) continue;
    // Skip models currently marked unhealthy (failed ≥2× recently).
    // Health decays after 15 min, so a recovered model gets re-probed next scan.
    if (isUnhealthy(cache, ref)) continue;
    // Skip models on the learned blocklist (ADR-0008) until their TTL expires.
    if (isBlocked(cache, ref)) continue;
    // Skip user-excluded models: `exclude` means "never use, for anything",
    // classification included (owner decision 2026-10-03 — a stealth model
    // was classifying prompts despite the user excluding it from routing).
    if (cfg.exclude && isExcluded(ref, { rules: cfg.exclude, cfg, cache })) continue;
    // Classifier-only paid guard (see isPaidForClassifier): a price of 0 in
    // the catalog does not make a paid_models_from model free for classification.
    if (isPaidForClassifier(ref, cfg.exclude)) continue;

    const price = lookupPrice(ref);
    // gdpval lookup: model_score_cache maps ref → slug; gdpval_scores maps slug → score.
    const slug = cache.model_score_cache?.[ref];
    const gdpval = slug ? cache.gdpval_scores?.[slug] : undefined;

    if (price && price.output !== 'unknown' && price.output <= maxPrice) {
      // Has a REAL per-token price within budget.
      if (gdpval !== undefined && gdpval <= maxGdpval) {
        // Tier A: cheap AND low-gdpval — best.
        tierA.push({ ref, price: price.output, gdpval });
      } else {
        // Tier B: cheap, gdpval unknown or above threshold (still cheap — worth probing).
        tierB.push({ ref, price: price.output });
      }
    } else if (!price && (m.cost_per_m ?? 0) === 0) {
      // Tier C: no real pricing, but provider-level placeholder says $0.
      // (Generic direct-API providers like mistral-zai.) Probe will decide.
      tierC.push(ref);
    }
    // else: has a real price ABOVE budget — excluded (too expensive for classification).
  }

  // Sort Tier A by (price asc, gdpval asc) — cheapest + simplest first.
  tierA.sort((a, b) => a.price - b.price || a.gdpval - b.gdpval);
  // Sort Tier B by price asc — cheapest first.
  tierB.sort((a, b) => a.price - b.price);

  // Assemble with PROVIDER DIVERSITY via round-robin interleaving.
  //
  // Why: a strict "Tier A then B then C" order lets one provider monopolize
  // the candidate list. Observed in production (2026-09-02): the user's
  // OpenRouter free-tier daily limit was exhausted (429 on all :free models)
  // AND their OpenRouter guardrails blocked several free models (404). The
  // 12 Tier-B OpenRouter candidates filled every slot, so Tier C (Mistral
  // models with a working key) was never probed → 0 working models cached →
  // classifier fell through to a heavy model for every prompt.
  //
  // Round-robin by provider prevents this: we take turns picking one
  // candidate per provider across all tiers, so a single down/rate-limited
  // provider can never starve the others. Within each provider's picks,
  // Tier A comes before B before C (best-first).
  //
  // Group candidates by provider, preserving tier order within each provider.
  const byProvider = new Map<string, string[]>();
  const addProv = (ref: string): void => {
    const prov = ref.slice(0, ref.indexOf('/'));
    if (!byProvider.has(prov)) byProvider.set(prov, []);
    byProvider.get(prov)!.push(ref);
  };
  // Per-provider: Tier A first, then B, then C (already sorted within tier).
  for (const { ref } of tierA) addProv(ref);
  for (const { ref } of tierB) addProv(ref);
  for (const ref of tierC) addProv(ref);

  const providers = [...byProvider.keys()];
  const result: string[] = [];
  const seen = new Set<string>();
  const idx = new Map<string, number>(); // provider → next pick index
  // Round-robin: keep taking the next candidate from each provider in turn.
  let madeProgress = true;
  while (result.length < maxCandidates && madeProgress) {
    madeProgress = false;
    for (const prov of providers) {
      if (result.length >= maxCandidates) break;
      const picks = byProvider.get(prov)!;
      const i = idx.get(prov) ?? 0;
      if (i >= picks.length) continue;
      idx.set(prov, i + 1);
      const ref = picks[i];
      if (seen.has(ref)) continue;
      seen.add(ref);
      result.push(ref);
      madeProgress = true;
    }
  }
  return result;
}

/**
 * Returns the cached, verified-working cloud-chain model list.
 * Empty array if the probe hasn't run yet (or the cache was invalidated by a
 * fresh scan). The classifier should fall back to {@link selectClassifierCandidates}
 * + the existing try-each-model loop in that case.
 */
export function getCachedCloudModels(cache: Cache): string[] {
  if (cache.classifier_cloud_probe_sig !== PROBE_SIGNATURE) return [];
  return cache.classifier_cloud_models ?? [];
}

/**
 * Probes candidate models and caches the ones that classify every probe case
 * correctly (quality probe — see {@link PROBE_CASES}). Intended to run
 * at the end of {@link scan} (after the scan cache is saved), so the working
 * list is ready before the first classification needs it.
 *
 * The probe is bounded: at most {@link MAX_PROBE_CANDIDATES} candidates, each
 * with a {@link PROBE_TIMEOUT_MS} timeout, and it stops as soon as
 * {@link MAX_WORKING_MODELS} successes are found (we don't need more than
 * that for a chain).
 *
 * @returns the list of verified-working refs (also written to cache).
 */
export async function probeAndCache(
  cfg: Config,
  cache: Cache,
  pctx: ProbeContext,
  onLog?: (msg: string) => void
): Promise<string[]> {
  const candidates = selectClassifierCandidates(cfg, cache);
  const log = onLog ?? ((): void => {});
  log(`[classifier-probe] probing ${candidates.length} candidate(s) for cloud-chain availability`);

  const working: string[] = [];

  for (const ref of candidates) {
    if (working.length >= MAX_WORKING_MODELS) break;
    try {
      const model = pctx.findModel(ref);
      if (!model) {
        log(`[classifier-probe] ${ref} not in pi registry — skipping`);
        continue;
      }
      if (pctx.hasConfiguredAuth && !pctx.hasConfiguredAuth(model)) {
        log(`[classifier-probe] ${ref} skipped — provider not configured (no credentials)`);
        continue;
      }
      // Quality probe: the candidate must classify EVERY probe case correctly
      // (incl. the HINT-narration trap) — not just answer a ping.
      let failReason = '';
      // A provider error (the API refused) feeds the blocklist; a wrong
      // classification does not — the model answered, so the API works.
      let providerError = '';
      let answered = false;
      for (const tc of PROBE_CASES) {
        const prompt = buildClassificationPrompt(tc.prompt, tc.contextBlock ?? '');
        // Per-case timeout via AbortController-style options if supported;
        // completeSimple is expected to honor options.signal.
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), PROBE_TIMEOUT_MS);
        try {
          const result = await pctx.completeSimple(
            model,
            { messages: [{ role: 'user' as const, content: prompt, timestamp: Date.now() }] },
            { signal: ac.signal }
          );
          if (!result || result.errorMessage || result.stopReason === 'error') {
            failReason = `${tc.name}: ${result?.errorMessage ?? 'error stop'}`;
            providerError = result?.errorMessage ?? '';
            break;
          }
          answered = true;
          const raw = (result.content ?? [])
            .filter(
              (b): b is Extract<(typeof result.content)[number], { type: 'text' }> =>
                b?.type === 'text' && typeof b.text === 'string'
            )
            .map((b) => b.text)
            .join('');
          const verdict = judgeProbeReply(raw, tc);
          if (!verdict.ok) {
            failReason = `${tc.name}: ${verdict.reason}`;
            break;
          }
        } finally {
          clearTimeout(timer);
        }
      }
      if (!failReason) {
        working.push(ref);
        log(`[classifier-probe] ${ref} OK`);
      } else {
        log(`[classifier-probe] ${ref} failed: ${failReason}`);
        // Feed the probe failure into the health system so a consistently-
        // broken candidate (e.g. one that 422s or misclassifies) is excluded
        // from the next scan's selectClassifierCandidates via isUnhealthy
        // (roborev 445 MEDIUM).
        recordModelFailure(cache, ref);
      }
      // An error stop without text is neither: it proves nothing either way.
      if (providerError) {
        const entry = recordBlocklistFailure(cache, ref, providerError);
        if (entry) log(formatBlockLogLine(ref, entry));
      } else if (answered && recordBlocklistSuccess(cache, ref)) {
        // A TTL-expired block answered again during the probe — narrate the
        // clear, mirroring the stream path, so log forensics sees it.
        log(`[router] ${ref} answered after its blocklist entry expired — block cleared`);
      }
    } catch (e) {
      // A thrown exception is not evidence about the model either way UNLESS it
      // is a transport failure. Pi reports a provider refusal as an
      // AssistantMessage with stopReason 'error' (handled above), so a
      // programming error from our own side lands here — and recording it cost
      // 22 blocklist entries plus 15 unhealthy OpenRouter models (detached
      // completeSimple, 2026-11-17). Log it, blame nobody.
      if (isRouterSideError(e)) {
        log(
          `[classifier-probe] ${ref} failed: ${(e as Error).message} ` +
            '(router-side error — not counted against the model)'
        );
        continue;
      }
      log(`[classifier-probe] ${ref} failed: ${(e as Error).message}`);
      recordModelFailure(cache, ref);
      const entry = recordBlocklistFailure(cache, ref, (e as Error).message);
      if (entry) log(formatBlockLogLine(ref, entry));
    }
  }

  cache.classifier_cloud_models = working;
  cache.classifier_cloud_probe_sig = PROBE_SIGNATURE;
  log(
    `[classifier-probe] ${working.length} working model(s) cached: ${working.join(', ') || '(none)'}`
  );
  return working;
}

/**
 * True if the cached cloud-chain list is present (probe has run this scan cycle).
 * Note: an empty list IS valid (means the probe ran but everything failed) —
 * the classifier should then fall back to selectClassifierCandidates + the
 * try-each loop. This function only reports presence, not usability.
 */
export function hasProbedCloudChain(cache: Cache): boolean {
  return (
    Array.isArray(cache.classifier_cloud_models) &&
    cache.classifier_cloud_probe_sig === PROBE_SIGNATURE
  );
}
