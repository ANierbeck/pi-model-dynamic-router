/**
 * Virtual group registration, extracted from index.ts (refactor plan
 * 2026-10-02, task 8): registerGroupProviders (virtual providers per model
 * group, Ü1 own-set guard via registeredGroupProviderNames) and
 * registerGroupModels (Ollama merge-not-replace registration, ADR-0021: the
 * router never registers models Pi does not know). buildOrchestratorContext
 * deliberately stays in index.ts. Pure code motion.
 */

import { routerLog, warnLog } from './logger.ts';
import { setPiRegisteredProviders, setModelRegistry } from './metrics.ts';
import { buildOllamaProviderModels } from './ollama-context.ts';
import { PI_BUILTIN_PROVIDER_IDS } from './providers.ts';
import type { Cache, Config, Metrics } from './types.ts';
import {
  UNDECLARED_CACHE_ECONOMICS,
  sameCacheEconomics,
  type DeclaredCacheEconomics,
} from './cache-warming.ts';
import type {
  Api,
  Model,
  Context,
  Provider,
  SimpleStreamOptions,
  AssistantMessageEventStream,
} from '@earendil-works/pi-ai';
import type {
  ExtensionAPI,
  ExtensionContext,
  ProviderConfig,
} from '@earendil-works/pi-coding-agent';

/**
 * Dependencies createGroupRegistration reads from index.ts's extension closure. Exposed as
 * live accessors (getters, plus setters for state the moved code writes), so
 * every read sees the CURRENT closure value — index.ts reassigns cfg/router/
 * managers on reload, and a captured copy would go stale.
 */
interface GroupRegistrationDeps {
  readonly cache: Cache;
  readonly cfg: Config;
  readonly getM: (ref: string) => Metrics;
  readonly groupStream: (
    model: Model<Api>,
    context: Context,
    options?: SimpleStreamOptions
  ) => AssistantMessageEventStream;
  readonly pi: ExtensionAPI;
  readonly resolve: (name: string) => { selected: string; candidates: string[] } | null;
  readonly sessionCtx: ExtensionContext | null;
  /** Real context window of a model ref (registry first, scan cache second), or null if unknown. */
  readonly contextWindow: (ref: string) => number | null;
}

/**
 * Upper bound for the contextWindow advertised by a virtual group model
 * (owner decision 2026-10-03). Pi compacts the session when contextTokens >
 * contextWindow - reserveTokens, so this is effectively the compaction
 * threshold for every router-group session. 250k keeps big-window members
 * (zai-glm-5-3: 1M) from compacting at ~112k, while still bounding the
 * per-request input cost against the Mistral monthly token cap.
 */
export const VIRTUAL_GROUP_CONTEXT_CAP = 250_000;

/** Pi's own contextWindow default for models that do not declare one. */
const PI_DEFAULT_CONTEXT_WINDOW = 128_000;

/**
 * Lower bound for the advertised group window. Pi reserves 16,384 tokens
 * (reserveTokens) below the contextWindow before compacting; a group whose
 * largest real window is below that reserve (e.g. a tiny-models-only local
 * group) would otherwise trip the compaction check on EVERY turn. The
 * floor keeps compaction sane while the driveStream pre-flight guard —
 * which uses each candidate's OWN window — still protects real overflows.
 */
export const VIRTUAL_GROUP_WINDOW_FLOOR = 32_768;

/**
 * contextWindow for a virtual group model: the LARGEST real window among its
 * candidates, floored at VIRTUAL_GROUP_WINDOW_FLOOR and capped at
 * VIRTUAL_GROUP_CONTEXT_CAP. Max (not min) because the driveStream
 * pre-flight guard already skips candidates whose own window is too small
 * for the current context, so the group can carry whatever its biggest
 * member can. Pi's 128k default when no candidate window is known.
 */
export function virtualGroupContextWindow(
  refs: readonly string[],
  lookup: (ref: string) => number | null
): number {
  const known = refs.map(lookup).filter((cw): cw is number => typeof cw === 'number' && cw > 0);
  if (known.length === 0) return PI_DEFAULT_CONTEXT_WINDOW;
  return Math.max(
    VIRTUAL_GROUP_WINDOW_FLOOR,
    Math.min(VIRTUAL_GROUP_CONTEXT_CAP, Math.max(...known))
  );
}

/**
 * A registry model plus the forward-compat metadata fields the ADR-0019
 * round-trip preserves. `providerOptions` is not on Model's public type
 * (roborev 719: pi-ai never reads it at request time — it is registered as
 * forward-compat metadata), so the intersection documents exactly which
 * extra field the merge path reads.
 */
type RegistryModel = Model<Api> & {
  providerOptions?: unknown;
  /** Image/audio models carry output modality fields chat Model does not. */
  output?: unknown;
};

export interface GroupRegistration {
  registerGroupProviders: () => void;
  registerGroupModels: (ctx: ExtensionContext) => void;
  /** The window a registered group model carries, or undefined. */
  groupContextWindow: (groupName: string) => number | undefined;
  /**
   * Declare the cache economics of the model that served a request on the
   * group model Pi asked for (`groupName`/`modelId`), so Pi's CacheWarmer
   * can judge a warm (docs/plans/2026-11-20-honor-pi-cache-warming.md,
   * step 1). The provider serves its models live, so a declaration needs no
   * re-registration (spike condition G1b); ids the router did not register
   * are ignored.
   */
  declareCacheEconomics: (
    groupName: string,
    modelId: string,
    economics: DeclaredCacheEconomics
  ) => void;
}

/** What one registration of a group provider needs, kept for re-registration. */
interface GroupProviderSpec {
  label: string;
  contextWindow: number;
  isDynamic: boolean;
}

export function createGroupRegistration(rt: GroupRegistrationDeps): GroupRegistration {
  /**
   * Group provider names the router itself registered. Own-set tracking so
   * the session_start re-register can distinguish "id we own → re-register"
   * from "id someone else owns → refuse" (Ü1): by session_start,
   * getRegisteredProviderIds() contains every group WE registered at load
   * time, and a naive registry guard would skip re-registering all of them.
   */
  const registeredGroupProviderNames = new Set<string>();

  /** The last registration spec per group (declareCacheEconomics re-uses it). */
  const groupSpecs = new Map<string, GroupProviderSpec>();

  /**
   * Cache economics declared per group model (`<group>/<model id>`). Process-
   * wide like the providers themselves: two sessions of one group in one
   * process share the declaration (plan decision O3, accepted). Survives the
   * session_start re-registration — the next served request corrects it.
   */
  const declaredEconomics = new Map<string, DeclaredCacheEconomics>();

  /** One catalog entry per group: its own id. */
  function groupModelIds(groupName: string): string[] {
    return [groupName];
  }

  /** The group's models as Pi's catalog lists them, built from the current spec. */
  function groupModels(groupName: string, spec: GroupProviderSpec): Model<Api>[] {
    const names = [spec.label];
    return groupModelIds(groupName).map((id, i) => {
      // Zero price and no prompt-cache lifetime until a request was served:
      // then the served model's (Pi's CacheWarmer reads both).
      const economics = declaredEconomics.get(`${groupName}/${id}`) ?? UNDECLARED_CACHE_ECONOMICS;
      return {
        id,
        name: names[i],
        // A unique placeholder api name — never a real Api: the provider
        // streams every request itself, the value only has to be distinct
        // per group.
        api: `router-group-${groupName}` as Api,
        provider: groupName,
        baseUrl: 'https://router.local', // not used — the provider streams itself
        reasoning: true,
        input: ['text', 'image'] as ('text' | 'image')[],
        cost: economics.cost,
        ...(economics.promptCache ? { promptCache: economics.promptCache } : {}),
        contextWindow: spec.contextWindow,
        maxTokens: 64_000,
      };
    });
  }

  /**
   * A group provider is the dispatch layer behind the `router/dynamic`
   * virtual model (plan docs/plans/2026-11-21-virtual-models-migration.md,
   * step 2). A native pi-ai provider: its models stay in Pi's catalog
   * (`getModel`: route()'s target, `--model`, delegation), `filterModels`
   * keeps them out of the availability list (`/model`, scoped models). It
   * reads its spec live, so it is registered once: every re-registration
   * shows the hidden models in Pi's availability snapshot until the queued
   * refresh lands (spike condition G1b,
   * docs/research/2026-11-21-router-shape-spike.md).
   */
  function registerGroupProvider(groupName: string, spec: GroupProviderSpec): void {
    groupSpecs.set(groupName, spec);
    if (registeredGroupProviderNames.has(groupName)) return;
    const stream = (
      model: Model<Api>,
      context: Context,
      options?: SimpleStreamOptions
    ): AssistantMessageEventStream => rt.groupStream(model, context, options);
    const provider: Provider = {
      id: groupName,
      name: `Router group ${groupName}`,
      auth: {
        apiKey: {
          name: 'Router group (no credential)',
          // Always configured: the group streams through the members' own
          // providers, which carry the real credentials.
          resolve: () => Promise.resolve({ auth: {}, source: 'router' }),
        },
      },
      getModels: () => {
        const current = groupSpecs.get(groupName);
        return current ? groupModels(groupName, current) : [];
      },
      filterModels: () => [],
      stream: stream as Provider['stream'],
      streamSimple: stream,
    };
    rt.pi.registerProvider(provider);
    registeredGroupProviderNames.add(groupName);
  }

  function declareCacheEconomics(
    groupName: string,
    modelId: string,
    economics: DeclaredCacheEconomics
  ): void {
    const spec = groupSpecs.get(groupName);
    if (!spec || !groupModelIds(groupName).includes(modelId)) return;
    const key = `${groupName}/${modelId}`;
    if (sameCacheEconomics(declaredEconomics.get(key) ?? UNDECLARED_CACHE_ECONOMICS, economics))
      return;
    declaredEconomics.set(key, economics);
    routerLog(
      `[cache-warm] ${key} declares ${economics.promptCache ? 'a prompt-cache lifetime' : 'no prompt-cache lifetime'} for Pi's cache warming`
    );
  }

  /**
   * Register virtual providers for each model group (strategic, tactical, etc).
   * Called synchronously during extension load so groups are available for
   * --model resolution before session_start fires, and again at
   * session_start (with a registry available) to refresh resolution labels.
   */
  function registerGroupProviders(): void {
    // Dynamic groups route each prompt into one of the static groups, so
    // their window is derived from the union of all static candidates.
    // resolve() is called once per static group here and reused below.
    const resolvedByGroup = new Map<string, { selected: string; candidates: string[] }>();
    for (const [groupName, groupCfg] of Object.entries(rt.cfg.model_groups)) {
      if (groupCfg.method === 'dynamic') continue;
      const res = rt.resolve(groupName);
      if (res) resolvedByGroup.set(groupName, res);
    }
    const staticCandidates = new Set<string>();
    for (const res of resolvedByGroup.values())
      for (const ref of res.candidates) staticCandidates.add(ref);

    for (const [groupName, groupCfg] of Object.entries(rt.cfg.model_groups)) {
      // `method: 'dynamic'` groups never resolve here — resolve() always
      // returns null for them by design (see routing.ts Router.resolve):
      // the actual model is picked per-prompt by the classifier hook inside
      // groupStream, not statically at registration time. Calling resolve()
      // anyway would just display a misleading "→ none" in Pi's model
      // picker, so skip it and use a label that reflects what the group
      // actually does.
      const isDynamicGroup = groupCfg.method === 'dynamic';

      // Ü1 guard (AGENTS.md §6; final v1.6.0 review finding I3). The old
      // comment claimed "safe by construction (ADR-0019)" — that only held
      // for the shipped group names. pi.registerProvider REPLACES the
      // provider's `models` array wholesale, so a user-defined group named
      // e.g. "openai" would wipe pi's entire openai catalog for the session.
      // Two-layer guard:
      // 1. Static denylist of pi's builtin provider ids — the only option
      //    at extension load, where pi's extension API exposes no registry
      //    query (a foreign extension registered before us is undetectable
      //    here; documented limitation).
      // 2. At the session_start re-register (when a modelRegistry is
      //    available), refuse ids that are registered but NOT ours.
      if (PI_BUILTIN_PROVIDER_IDS.has(groupName)) {
        routerLog(
          `[groups] Refusing to register model group "${groupName}" as a provider: it would ` +
            `replace pi's builtin provider of the same name (Ü1). Rename the group in router-config.json.`
        );
        continue;
      }
      if (
        rt.sessionCtx?.modelRegistry &&
        !registeredGroupProviderNames.has(groupName) &&
        rt.sessionCtx.modelRegistry.getRegisteredProviderIds().includes(groupName)
      ) {
        routerLog(
          `[groups] Refusing to register model group "${groupName}" as a provider: ` +
            `another extension already registered that provider id (Ü1). Rename the group.`
        );
        continue;
      }

      const res = isDynamicGroup ? null : (resolvedByGroup.get(groupName) ?? null);
      const resolvedRef = res?.selected ?? 'none';
      const contextWindow = virtualGroupContextWindow(
        isDynamicGroup ? [...staticCandidates] : (res?.candidates ?? []),
        rt.contextWindow
      );
      const label = isDynamicGroup
        ? `${groupName} → auto-classify`
        : `${groupName} → ${resolvedRef}`;

      registerGroupProvider(groupName, { label, contextWindow, isDynamic: isDynamicGroup });
    }
  }

  // ── Events ─────────────────────────────────────────────────────────────

  function registerGroupModels(ctx: ExtensionContext): void {
    // ADR-0021 (2026-10-02): the router NEVER registers models — or
    // providers — Pi does not already know. This block used to be the
    // scan-union: it resolved keys, round-tripped Pi's own registered models
    // (Ü1 / ADR-0019 field allow-list), and registered the scan-discovered
    // rest under PROVIDER_MAP's api (openai-completions for mistral). That
    // added 29 Mistral models Pi's catalog does not ship — including OCR and
    // audio models registered as chat models — and was the root cause of the
    // Mistral 422 "store" rejections. Pi's registry is the single source of
    // truth for the cloud inventory; the scan now only enriches data
    // (gdpval, pricing, local capabilities) for refs Pi can resolve.
    // Everything that made re-registration "safe" (Ü1 round-trip, roborev
    // 425/426/649 wipes, ADR-0019 non-chat preservation) retired with it.

    // Ollama registration. Ollama defaults to num_ctx=32768 when the request
    // omits options.num_ctx; many models support far more (qwen3.5→262K,
    // gemma4→131K), so prompts >32K truncate unless num_ctx is sent.
    //
    // Per Guardrail 3 + Ü1, this must NOT overwrite an existing Ollama
    // registration: pi-known Ollama models are authoritative and WIN the
    // merge below (their typed fields are round-tripped untouched). num_ctx
    // comes from the REAL capabilities the scan captured live from Ollama's
    // /api/show (see src/ollama-context.ts + src/capabilities.ts) — no
    // hardcoded table, no dependency on any specific Ollama extension.
    //
    // METADATA ONLY (roborev 719, verified against pi-ai 1.0.0 dist): pi-ai
    // never reads a model-level `providerOptions` field at request time —
    // only `samplingParams` reaches the request body. So providerOptions.
    // num_ctx on registered models is FORWARD-COMPAT METADATA (correct
    // values from /api/show for the day pi-ai forwards them), not a runtime
    // knob. What IS load-bearing at runtime is the `contextWindow` field:
    // Pi uses it for compaction, overflow avoidance ('context window
    // 32768 < 35514 tokens needed') and candidate filtering. Ollama's own
    // server-side truncation is governed by OLLAMA_CONTEXT_LENGTH /
    // Modelfile PARAMETER num_ctx — outside the router's reach (owner
    // decision if that ever needs raising).
    //
    // KNOWN LIMITATIONS (roborev 719):
    //   - the registration pins apiKey 'ollama' + http://localhost:11434/v1;
    //     a models.json ollama provider with a DIFFERENT baseUrl/apiKey
    //     would be overridden on the merge path. Accepted: the scan only
    //     ever inventories localhost:11434, so remote/proxy Ollama setups
    //     were never routable through this block anyway.
    //   - once registered, a scan-only model stays registered for the
    //     process lifetime even if it is deleted from Ollama (the next
    //     scan drops it from the cache, but getAll() keeps reporting the
    //     old entry until pi restarts).
    //   - after a merge the extension overlay owns the ollama model list,
    //     so hand-edits to models.json ollama models are masked until the
    //     next pi restart (the overlay wins over the re-read models.json).
    //   - ordering (pre-existing, not introduced here): registerGroupModels
    //     runs at session_start BEFORE the background scan fills the cache,
    //     so on a brand-new machine (no scan cache yet) the FIRST session
    //     registers nothing and Ollama models appear from the second
    //     session onward.
    //
    // GUARD FIX (2026-10-02, owner decision on the defect found during the
    // ADR-0021 investigation): the old guard compared TAGGED scan ids
    // (`gemma4:latest`) against UNTAGGED models.json ids (`gemma4`) with
    // exact find() — it never matched, so the router re-registered Ollama
    // on EVERY session_start (83× in the live log), and because
    // applyExtension drops models.json entries whenever the extension
    // overlay defines `models` (ADR-0019), that re-registration WIPED the
    // user's models.json registration every session.
    //
    // The fix is a MERGE, not a skip and not a replace:
    //   - pi-known Ollama models are round-tripped with their typed fields
    //     and WIN the normalized-id dedup (`gemma4` ≡ `gemma4:latest`;
    //     tagged variants like `gemma4:12b-mlx` stay distinct and are added),
    //   - scan-only models are ADDED with real contextWindow (Pi-side
    //     compaction/overflow correctness) and providerOptions.num_ctx
    //     metadata — this registration is the ONLY source of the user's
    //     classifier models (e.g. `ollama/mistral-nemo:latest`), which live
    //     in neither Pi's catalog nor models.json. Known models are
    //     round-tripped AS-IS (a user-set providerOptions is never
    //     overwritten — roborev 719 found model-level providerOptions
    //     inert in pi-ai 1.0.0, so an enrichment branch would be dead
    //     weight; dropped rather than kept inconsistent),
    //   - if the registry already knows every scanned model, NOTHING is
    //     registered (idempotent — models.json stays the sole overlay).
    try {
      const ollamaModels = (rt.cache.available_models ?? []).filter((m) => m.provider === 'ollama');
      if (ollamaModels.length > 0) {
        // Pi's current Ollama models: models.json and/or a prior
        // registration. getAll() is chat-only (ADR-0019) — fine here:
        // local Ollama models are chat models and Pi ships no builtin
        // ollama catalog with non-chat inventory. find() fallback (over
        // the scanned ids) keeps hosts without getAll() working.
        let piKnownModels: RegistryModel[] = [];
        try {
          piKnownModels = (ctx.modelRegistry.getAll?.() ?? []).filter(
            (m: Model<Api>) => m.provider === 'ollama'
          );
        } catch {
          piKnownModels = [];
        }
        if (!piKnownModels.length) {
          // Fallback for hosts without getAll(): try both tagged and
          // untagged variants (the guard-bug fix is normalization-aware,
          // so the fallback must be too — otherwise it regresses to the
          // pre-fix wipe behavior when getAll() is absent).
          for (const m of ollamaModels) {
            const tagged = m.id;
            const untagged = tagged.endsWith(':latest')
              ? tagged.slice(0, -':latest'.length)
              : tagged;
            const found =
              ctx.modelRegistry.find('ollama', tagged) ??
              ctx.modelRegistry.find('ollama', untagged);
            if (found) piKnownModels.push(found);
          }
        }
        // Normalized-id dedup: Ollama resolves an untagged name to
        // `:latest`, so `gemma4` (models.json) and `gemma4:latest` (scan)
        // name the SAME model — the registry version wins (its typed fields
        // are the user's intent). Other tags are genuinely different models.
        const normId = (id: string): string =>
          id.endsWith(':latest') ? id.slice(0, -':latest'.length) : id;
        const knownByNorm = new Map<string, RegistryModel>();
        for (const m of piKnownModels) knownByNorm.set(normId(m.id), m);
        const newScanModels = ollamaModels.filter((m) => !knownByNorm.has(normId(m.id)));

        if (!piKnownModels.length) {
          // Pi does not know Ollama at all: register the scan inventory
          // with real num_ctx (the original pre-guard-fix behavior).
          const providerModels = buildOllamaProviderModels(ollamaModels);
          rt.pi.registerProvider('ollama', {
            name: 'Ollama (local)',
            baseUrl: 'http://localhost:11434/v1',
            apiKey: 'ollama',
            api: 'openai-completions',
            models: providerModels,
          });
          routerLog(
            `[router] Registered Ollama with real contextWindow (+ num_ctx metadata) for ${providerModels.length} model(s) (Pi did not know Ollama)`
          );
        } else if (newScanModels.length > 0) {
          // MERGE: round-trip pi-known models AS-IS (ADR-0019 field
          // allow-list — applyExtension would otherwise drop the
          // models.json entries; a user-set providerOptions is preserved,
          // never enriched/overwritten), then add the scan-only models.
          // The allow-list has to carry every field pi reads back from a
          // registration: rank/label order and annotate the /model picker
          // (rank is described as a cross-provider scale, so dropping it
          // silently re-sorted the user's list) and
          // samplingParamsByThinkingLevel would disappear with it
          // (PR #236 review, 2026-12-12).
          // The conditional spreads make every field optional to TS; at
          // runtime a field is only spread when defined, so the entries
          // satisfy ProviderModelConfig. The cast documents that gap.
          const existingModels = piKnownModels.map(
            (m) =>
              ({
                id: m.id,
                name: m.name,
                ...(m.api !== undefined ? { api: m.api } : {}),
                ...(m.baseUrl !== undefined ? { baseUrl: m.baseUrl } : {}),
                ...(m.reasoning !== undefined ? { reasoning: m.reasoning } : {}),
                ...(m.thinkingLevelMap !== undefined
                  ? { thinkingLevelMap: m.thinkingLevelMap }
                  : {}),
                ...(m.input !== undefined ? { input: m.input } : {}),
                ...(m.cost !== undefined ? { cost: m.cost } : {}),
                ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
                ...(m.maxTokens !== undefined ? { maxTokens: m.maxTokens } : {}),
                ...(m.headers !== undefined ? { headers: m.headers } : {}),
                ...(m.compat !== undefined ? { compat: m.compat } : {}),
                ...(m.rank !== undefined ? { rank: m.rank } : {}),
                ...(m.label !== undefined ? { label: m.label } : {}),
                ...(m.samplingParamsByThinkingLevel !== undefined
                  ? { samplingParamsByThinkingLevel: m.samplingParamsByThinkingLevel }
                  : {}),
                ...(m.type !== undefined ? { type: m.type } : {}),
                ...(m.output !== undefined ? { output: m.output } : {}),
                ...(m.inputLimits !== undefined ? { inputLimits: m.inputLimits } : {}),
                ...(m.promptCache !== undefined ? { promptCache: m.promptCache } : {}),
                ...(m.samplingParams !== undefined ? { samplingParams: m.samplingParams } : {}),
                ...(m.providerOptions !== undefined ? { providerOptions: m.providerOptions } : {}),
              }) as NonNullable<ProviderConfig['models']>[number]
          );
          const providerModels = [...existingModels, ...buildOllamaProviderModels(newScanModels)];
          rt.pi.registerProvider('ollama', {
            name: 'Ollama (local)',
            baseUrl: 'http://localhost:11434/v1',
            apiKey: 'ollama',
            api: 'openai-completions',
            models: providerModels,
          });
          routerLog(
            `[router] Merged Ollama registration: kept ${existingModels.length} pi-known model(s), added ${newScanModels.length} scan-only model(s)`
          );
        }
        // else: the registry already knows every scanned model — register
        // NOTHING (pre-fix this re-registered and wiped models.json).
      }
    } catch (e) {
      warnLog('[router] Ollama registration failed:', e);
    }

    // F11 (2026-09-02): refresh the metrics module's view of pi's registered
    // providers after registration. registerGroupModels may have registered
    // the LOCAL Ollama provider, and registerGroupProviders the router's
    // virtual group providers — stripProvider needs to recognize them too.
    // (ADR-0021: no cloud provider is registered here anymore.)
    try {
      const ids = ctx.modelRegistry.getRegisteredProviderIds?.() ?? [];
      setPiRegisteredProviders(ids);
      // Refresh the registry handle too — the registrations above may have
      // added providers whose `Model.cost` we now want to read.
      setModelRegistry(ctx.modelRegistry);
    } catch {
      /* registry may not expose getRegisteredProviderIds — leave the existing set */
    }

    // Re-register group providers with updated resolution info
    registerGroupProviders();
  }

  /** The window a registered group model carries, or undefined. */
  function groupContextWindow(groupName: string): number | undefined {
    return groupSpecs.get(groupName)?.contextWindow;
  }

  return { registerGroupProviders, registerGroupModels, declareCacheEconomics, groupContextWindow };
}
