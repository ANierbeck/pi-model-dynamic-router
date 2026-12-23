/**
 * pi-model-router — Passive model group routing for pi
 *
 * Routes group names (simple/standard/code_complex/design/planning) to concrete models.
 * Balances intelligence, cost, and availability via:
 *   - GDPval-ranked selection pipelines
 *   - Subscription cost discount (sunk cost preference)
 *   - Exponential backoff on 429 + permanent costMux per provider
 *   - Passive throughput/latency tracking from observed turns
 */
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

import type { Config, Cache, Defaults } from './src/types.ts';
import { RateLimitManager } from './src/rate-limit.ts';
import { DiscoveryManager } from './src/discovery.ts';
import * as metricsModule from './src/metrics.ts';
import { lookupGdp, lookupContextWindow } from './src/metrics.ts';
import { countSessionErrorsSince } from './src/session-errors.ts';
import { CacheManager } from './src/cache.ts';
import { readRouterVersion } from './src/version.ts';
import { wedgeCooldownText, setWatchdogBreakerTuning } from './src/provider-watchdog.ts';
import {
  recordProviderFailure,
  recordBreakerSkip,
  isProviderOpen,
  resolveBreakerTuning,
  isLocalProviderName,
  type ProviderEvidenceKind,
} from './src/provider-breaker.ts';
import {
  resyncDynamicFromStatic,
  collectStaticContributions,
  registerRegistryProviderStubs,
  staticExcludeFingerprint,
  staticFreeModelsFingerprint,
  staticGroupsFingerprint,
  type StaticContributions,
} from './src/dynamic-config.ts';
import { loadLayeredConfig } from './src/config-loader.ts';
import { Router } from './src/routing.ts';
import {
  currentSessionId,
  emptyRouterTurnState,
  LiveSessionContexts,
  DEFAULT_MAX_SESSIONS,
  sessionIdOf,
  emptyTurnState,
  SessionStore,
  type TurnState,
} from './src/turn-state.ts';
import {
  classifyPrompt,
  type ClassificationResult,
  detectHintDirectly,
  getGroupForCategory,
  setCategoryGroupMapping,
} from './src/content-classifier.ts';
import { SessionEscalation } from './src/escalation.ts';
import { localClassifierPins, resolveLocalClassifierChain } from './src/classifier-local-probe.ts';
import { costTracker } from './src/cost-tracker.ts';
// Shared router logger (D2): the log functions live in src/logger.ts so every
// src/ module can log without reaching for console.* (which bypasses Pi's TUI
// and can land in the user's input field). Re-imported here for index.ts's own use.
import { routerLog, warnLog, errorLog, debugLog, setLogLevel } from './src/logger.ts';
import { homedir } from 'node:os';
import {
  buildPoolRecord,
  writePoolRecord,
  resolveClassifierLogConfig,
} from './src/classifier-decision-log.ts';
import { StreamOrchestrator, type StreamOrchestratorContext } from './src/stream-orchestrator.ts';
import { createContextUtils } from './src/context-utils.ts';
import { createLimitGlue } from './src/limit-glue.ts';
import { createModelResolveGlue } from './src/model-resolve-glue.ts';
import { createScanRunner } from './src/scan-runner.ts';
import { createDynamicConfigRunner } from './src/dynamic-config-runner.ts';
import { createFreeModelRegistration } from './src/free-model-registration.ts';
import { createStreamProxy } from './src/stream-proxy.ts';
import { createGroupRegistration } from './src/group-registration.ts';
import { registerSelectionModel } from './src/virtual-model.ts';
import {
  createPinHandoff,
  createServedGroups,
  createSelectionStateSource,
  dispatchGroupOf,
  STATE_ENTRY,
  VIRTUAL_MODEL_ID,
  VIRTUAL_PROVIDER,
} from './src/virtual-selection.ts';
import { createEventHandlers } from './src/event-handlers.ts';
import { createTools } from './src/tools.ts';
import { createCommands } from './src/commands.ts';

function loadDefaults(extDir: string): Defaults {
  const yamlPath = path.join(extDir, 'router-defaults.yaml');
  return YAML.parse(fs.readFileSync(yamlPath, 'utf-8')) as Defaults;
}

const _defaults = loadDefaults(path.dirname(fileURLToPath(import.meta.url)));
const COST_MUX_AT_HIT = _defaults.cost_mux_at_hit;
const MODELS_TTL = _defaults.models_ttl_ms;
const EMPTY_RESPONSE_TIMEOUT_MS = _defaults.empty_response_timeout_ms;
const REASONING_EMPTY_RESPONSE_TIMEOUT_MS = _defaults.reasoning_empty_response_timeout_ms;
const STALL_TIMEOUT_MS = _defaults.stall_timeout_ms;
const RATE_LIMIT_WAIT_MAX_MS = _defaults.rate_limit_wait_max_ms;
const OLLAMA_MAX_CONCURRENT_STREAMS = _defaults.ollama_max_concurrent_streams;
const GDPVAL_URL = _defaults.gdpval_url;
const LEADERBOARD_MODELS_URL = _defaults.leaderboard_models_url;

// Local-stream concurrency limiter (process-wide semaphore for ollama/lm-studio).
// Each local stream loads a full model into RAM; unbounded parallel streams
// (e.g. from subagent fan-out) can exhaust system memory and crash the host.
// tryStream() acquires before opening a local stream; the caller (driveStream)
// releases after consumeWithDetection() settles, in a finally block.
// localStreamLimit() and isLocalProvider() are defined inside the default
// export scope (where `cfg` is in scope) below; only the counter is here.
let localStreamsInFlight = 0;

// ── Extension ─────────────────────────────────────────────────────────────

/**
 * Fingerprint of the config inputs that legitimately change how many models a
 * scan keeps (exclusions, providers, groups). Stored in the dynamic config so
 * the scan-sanity regression check can tell a deliberate shrink from a collapse.
 */
function dynamicConfigFingerprint(c: Config): string {
  const basis = JSON.stringify({
    exclude: c.exclude ?? null,
    providers: Object.keys(c.providers ?? {}).sort(),
    groups: Object.keys(c.model_groups ?? {}).sort(),
  });
  return createHash('sha1').update(basis).digest('hex').slice(0, 12);
}

const defaultExport = function (pi: ExtensionAPI): void {
  const extDir = path.dirname(fileURLToPath(import.meta.url));
  const cfgPath = path.join(extDir, 'router-config.json');
  // Generated state (router-config.dynamic.json, .cache/scan-cache.json)
  // lives next to the extension unless PI_ROUTER_STATE_DIR points elsewhere.
  // The test harness uses this to keep every test file off the checkout.
  // SYNC RULE: every NEW file written under stateDir needs (a) a `!dist/<path>`
  // negation in package.json `files` and (b) an entry in
  // test/package-contents.test.ts STATE_FILES — otherwise the npm package
  // ships runtime state (roborev jobs 634/644).
  // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- empty string must fall through
  const stateDir = process.env.PI_ROUTER_STATE_DIR || extDir;
  // Scan-sanity acceptance of a smaller result requires a "settled" scan:
  // one that runs at least scan_settle_ms after start, when the model registry
  // is certainly loaded. A start-up race can repeat on every session start,
  // but it never produces a settled scan (review 2026-09-27).
  const routerStartedAt = Date.now();
  let settleRetryScheduled = false;
  const SCAN_REFUSAL_MAX_AGE_MS = 24 * 60 * 60_000;

  let cfg: Config;
  let staticCfg: Config; // Static configuration (always from the embedded router-config.json + its layers)
  // Clean-by-construction snapshot of what the static layers declare under
  // the merge keys — taken in load() right after loadLayeredConfig, BEFORE
  // any provider stub registration can mutate the config (review M1, 2026-10-07:
  // a snapshot taken at the write site could be stale or stub-polluted).
  let staticContributions: StaticContributions = {} as StaticContributions;
  // The ONE cache object: never reassigned. loadCache() re-reads disk into it,
  // so every holder (managers, router, metrics) sees the same state.
  const cache: Cache = {};
  let rateLimitManager: RateLimitManager;
  let discoveryManager: DiscoveryManager;
  let cacheManager: CacheManager;
  let router: Router;
  // gdpval/modelMap/lookupGdp state lives in metrics.ts (single source of truth).
  let scanning = false;
  let sessionStart = Date.now();
  // Whether sessionStart was set by THIS process's first session_start (the
  // anchor-reset rule lives in the session_start handler, review M2).
  let sessionAnchorInit = false;
  // Immediate re-render trigger for the footer error counter: pi's
  // setStatus (setExtensionStatus). The COUNT is not state of its own — it
  // is derived from the cache.session_errors ring buffer (entries with
  // ts >= sessionStart) and rendered directly as a footer part by the
  // router's own footer (which replaces pi's built-in footer — the only
  // renderer of extension statuses, review C1). setStatus additionally
  // triggers requestRender so a new error shows up immediately instead of
  // on the next 30s footer tick. One buffer, one anchor, one count: the
  // status line and /router errors stay 1:1 correlatable (owner requirement
  // 2026-09-27).
  let statusUpdater: ((key: string, text: string) => void) | null = null;
  function updateErrorStatusLine(): void {
    const n = countSessionErrorsSince(cache, sessionStart, process.pid);
    try {
      statusUpdater?.('router', n > 0 ? `\u26A0${n} err` : '');
    } catch {
      // No TUI in print/RPC modes — the buffer still records everything.
    }
  }

  // Debounced persistence for the session_errors ring buffer (review M1):
  // saveCache is a synchronous full-file JSON write; a candidate-chain burn
  // (17-18 failures in quick succession, the 2026-09-27 incident pattern)
  // must not trigger 17-18 synchronous writes. 2s coalescing bounds the
  // worst-case loss on a hard crash to one window; session_shutdown and the
  // every-10-turns save cover normal exits.
  let sessionErrorSaveTimer: ReturnType<typeof setTimeout> | null = null;
  function scheduleSessionErrorSave(): void {
    if (sessionErrorSaveTimer) return;
    sessionErrorSaveTimer = setTimeout(() => {
      sessionErrorSaveTimer = null;
      try {
        saveCache();
      } catch {
        // Best-effort: the next failure/shutdown save retries.
      }
    }, 2000);
    sessionErrorSaveTimer.unref?.();
  }
  // The router's own version, read lazily from package.json on the first
  // load() and logged once per process — so the log identifies WHICH
  // installation is active (important when several installs coexist).
  let routerVersion: string | null = null;
  // Category the dynamic classifier picked on the previous turn — feeds
  // short-prompt momentum ('yes', 'do it', 'mach das') in classifyPrompt so a
  // terse follow-up inherits the prior task's complexity instead of
  // re-classifying from near-zero signal.
  // Per-SESSION turn state (docs/plans/2026-11-07-session-keyed-turn-state.md):
  // curModel, activeGroup, lastDynamicModel, lastClassifiedCategory and turnStart
  // used to be closure variables — one copy per process, shared (and overwritten)
  // by in-process subagent sessions. The ambient session comes from
  // runInSession() at the handler/stream entry points.
  // An evicted session loses its turn model silently otherwise: leave a trace.
  const onEvict = (id: string): void =>
    debugLog(`[turn-state] evicted session ${id || '(default)'} (store full)`);
  const turnStates = new SessionStore(emptyTurnState, DEFAULT_MAX_SESSIONS, onEvict);
  const routerTurnStates = new SessionStore(emptyRouterTurnState, DEFAULT_MAX_SESSIONS, onEvict);
  const turn = (): TurnState => turnStates.forSession(currentSessionId());
  let sessionCtx: ExtensionContext | null = null;
  // Contexts of the sessions still alive: a session's shutdown restores the
  // latest remaining one instead of clearing the current context (a subagent's
  // shutdown used to take the parent's model registry with it).
  const liveSessions = new LiveSessionContexts<ExtensionContext>();
  const setSessionCtx = (ctx: ExtensionContext | null): void => {
    sessionCtx = ctx;
    if (ctx) liveSessions.start(sessionIdOf(ctx) ?? '', ctx);
  };

  // The session's branch state (migration plan step 3): run group, session
  // group and inherited category persist on pi.virtual-model-state entries, so
  // a fork and a /tree jump see their own branch's values and a restart keeps
  // them. The AMBIENT session's manager resolves the io — never the latest
  // ctx: a subagent child's session_start must not redirect the parent's
  // mid-turn writes into the child's session file.
  const ambientCtx = (): ExtensionContext | null => {
    // currentSessionId() is '' (the default entry) outside any session scope,
    // not undefined — a falsy sid means scope-less: fall back to the latest
    // ctx. A REAL sid that is not live (session ended, LRU-evicted) resolves
    // null — a write must never graft onto another session's branch.
    const sid = currentSessionId();
    return sid ? liveSessions.get(sid) : sessionCtx;
  };
  const selectionState = createSelectionStateSource({
    // Batches are per session (one source serves every session).
    session: () => currentSessionId(),
    branch: () => ambientCtx()?.sessionManager?.getBranch?.() ?? [],
    leafId: () => ambientCtx()?.sessionManager?.getLeafId?.() ?? undefined,
    appendState: (state) => {
      // The ctx types sessionManager as the Readonly pick; the runtime object
      // is pi's full SessionManager (appendCustomEntry, session-manager.d.ts).
      // Reach-through as in src/delegation.ts (registryRuntime.streamSimple).
      const full = ambientCtx()?.sessionManager as unknown as
        | { appendCustomEntry?: (customType: string, data?: unknown) => string }
        | undefined;
      full?.appendCustomEntry?.(STATE_ENTRY, {
        provider: VIRTUAL_PROVIDER,
        modelId: VIRTUAL_MODEL_ID,
        state,
      });
    },
  });

  // Compaction detection state
  let previousMessageCount = 0;
  let previousTokenCount = 0;

  // ── Session Escalation ─────────────────────────────────────────────────
  const escalation = new SessionEscalation();
  // Initialized early so buildOrchestratorContext can reference it before the
  // full tryStream helpers are defined. tryStream clears and repopulates it.
  let skipReasons = new Map<string, string>();

  const {
    estimateContextTokens,
    getModelContextWindow,
    updateModelContextWindow,
    getEmptyResponseTimeout,
    getStallTimeout,
    getRateLimitWaitMaxMs,
    extractLastUserPrompt,
    extractLastAssistantSnippet,
    isCompactionTurn,
  } = createContextUtils({
    get cfg() {
      return cfg;
    },
    get EMPTY_RESPONSE_TIMEOUT_MS() {
      return EMPTY_RESPONSE_TIMEOUT_MS;
    },
    get previousMessageCount() {
      return previousMessageCount;
    },
    set previousMessageCount(v) {
      previousMessageCount = v;
    },
    get previousTokenCount() {
      return previousTokenCount;
    },
    set previousTokenCount(v) {
      previousTokenCount = v;
    },
    get RATE_LIMIT_WAIT_MAX_MS() {
      return RATE_LIMIT_WAIT_MAX_MS;
    },
    get REASONING_EMPTY_RESPONSE_TIMEOUT_MS() {
      return REASONING_EMPTY_RESPONSE_TIMEOUT_MS;
    },
    get sessionCtx(): ExtensionContext | null {
      return sessionCtx;
    },
    get STALL_TIMEOUT_MS() {
      return STALL_TIMEOUT_MS;
    },
  });

  const {
    getM,
    costMux,
    isLimited,
    limitSecs,
    effCost,
    clearLimit,
    recordOk,
    observeFailure,
    recordStreamFailure,
    formatResetMsg,
    limitFreeDayCap,
    updateMetrics,
    lookupPrice,
    formatBlocklist,
    getUsage,
  } = createLimitGlue({
    get cache() {
      return cache;
    },
    get cacheManager() {
      return cacheManager;
    },
    get cfg() {
      return cfg;
    },
    get discoveryManager() {
      return discoveryManager;
    },
    get rateLimitManager() {
      return rateLimitManager;
    },
    get scheduleSessionErrorSave() {
      return scheduleSessionErrorSave;
    },
    get updateErrorStatusLine() {
      return updateErrorStatusLine;
    },
  });

  const { resolve, resolveForStream, detectGroup, fmtModel, getTopModels, allDiscoveredRefs } =
    createModelResolveGlue({
      get cache() {
        return cache;
      },
      get costMux() {
        return costMux;
      },
      get discoveryManager() {
        return discoveryManager;
      },
      get effCost() {
        return effCost;
      },
      get getM() {
        return getM;
      },
      get isLimited() {
        return isLimited;
      },
      get limitSecs() {
        return limitSecs;
      },
      get router() {
        return router;
      },
      // Route 2 of the pool replay (ADR-0027 log): one 'pool' record per group
      // resolution that drives a stream, appended to the decision log right
      // after the turn's decision record. Only the stream-driving resolve
      // callers (stream proxy + orchestrator, wired below with
      // resolveForStream) pass this through — group registration, /router and
      // the resolve_model_group tool resolve without logging, so the log holds
      // decisions, not non-decisions. Fail-open, and off unless the classifier
      // log is enabled — same gate as the decision records.
      logPool: (pool) => {
        const log = resolveClassifierLogConfig(cfg?.classifier?.log);
        if (!log) return;
        writePoolRecord(buildPoolRecord(pool), homedir(), log);
      },
    });

  const { populateLlmMatches, scan } = createScanRunner({
    get cache() {
      return cache;
    },
    get cacheManager() {
      return cacheManager;
    },
    get cfg() {
      return cfg;
    },
    get GDPVAL_URL() {
      return GDPVAL_URL;
    },
    get LEADERBOARD_MODELS_URL() {
      return LEADERBOARD_MODELS_URL;
    },
    get generateDynamicConfig() {
      return generateDynamicConfig;
    },
    get MODELS_TTL() {
      return MODELS_TTL;
    },
    get saveCache() {
      return saveCache;
    },
    get scanning() {
      return scanning;
    },
    set scanning(v) {
      scanning = v;
    },
    get sessionCtx(): ExtensionContext | null {
      return sessionCtx;
    },
  });

  const { generateDynamicConfig } = createDynamicConfigRunner({
    get cache() {
      return cache;
    },
    get cacheManager() {
      return cacheManager;
    },
    get cfg() {
      return cfg;
    },
    set cfg(v) {
      cfg = v;
    },
    get discoveryManager() {
      return discoveryManager;
    },
    set discoveryManager(v) {
      discoveryManager = v;
    },
    get dynamicConfigFingerprint() {
      return dynamicConfigFingerprint;
    },
    get populateLlmMatches() {
      return populateLlmMatches;
    },
    get rateLimitManager() {
      return rateLimitManager;
    },
    get routerTurnStates() {
      return routerTurnStates;
    },
    get router() {
      return router;
    },
    set router(v) {
      router = v;
    },
    get routerStartedAt() {
      return routerStartedAt;
    },
    get SCAN_REFUSAL_MAX_AGE_MS() {
      return SCAN_REFUSAL_MAX_AGE_MS;
    },
    get scanning() {
      return scanning;
    },
    get sessionCtx(): ExtensionContext | null {
      return sessionCtx;
    },
    get settleRetryScheduled() {
      return settleRetryScheduled;
    },
    set settleRetryScheduled(v) {
      settleRetryScheduled = v;
    },
    get stateDir() {
      return stateDir;
    },
    get staticCfg() {
      return staticCfg;
    },
    get staticContributions() {
      return staticContributions;
    },
  });

  const { registerFreeModelOnDemand } = createFreeModelRegistration({
    get cfg() {
      return cfg;
    },
    get pi() {
      return pi;
    },
    get sessionCtx(): ExtensionContext | null {
      return sessionCtx;
    },
    // ADR-0022: the router never resolves keys itself — pi does.
    get resolveApiKey() {
      return async (provider: string): Promise<string | null> =>
        (await sessionCtx?.modelRegistry?.getApiKeyForProvider?.(provider).catch?.(() => null)) ??
        null;
    },
  });

  const { groupStream, tryStream, consumeWithDetection, isLocalProvider, localStreamLimit } =
    createStreamProxy({
      get cfg() {
        return cfg;
      },
      get localStreamsInFlight() {
        return localStreamsInFlight;
      },
      set localStreamsInFlight(v) {
        localStreamsInFlight = v;
      },
      get OLLAMA_MAX_CONCURRENT_STREAMS() {
        return OLLAMA_MAX_CONCURRENT_STREAMS;
      },
      get registerFreeModelOnDemand() {
        return registerFreeModelOnDemand;
      },
      // Pool logging for the stream-driving resolutions only (ADR-0027):
      // this is the path that serves an actual group stream.
      get resolve() {
        return resolveForStream;
      },
      get sessionCtx() {
        return sessionCtx;
      },
      get skipReasons() {
        return skipReasons;
      },
      set skipReasons(v) {
        skipReasons = v;
      },
      get streamOrchestrator() {
        return streamOrchestrator;
      },
      get turnModel(): string {
        return turn().lastDynamicModel;
      },
      get cacheWarmTarget(): string {
        return turn().cacheWarmTarget;
      },
      set cacheWarmTarget(v: string) {
        turn().cacheWarmTarget = v;
      },
      get declareCacheEconomics() {
        return declareCacheEconomics;
      },
      unavailableReason: (ref: string): string | null =>
        isLimited(ref) ? 'rate-limited' : isBreakerOpenFor(ref) ? 'behind an open breaker' : null,
    });

  const { registerGroupProviders, registerGroupModels, declareCacheEconomics, groupContextWindow } =
    createGroupRegistration({
      get cache() {
        return cache;
      },
      get cfg() {
        return cfg;
      },
      get getM() {
        return getM;
      },
      get groupStream() {
        return groupStream;
      },
      get pi() {
        return pi;
      },
      get resolve() {
        return resolve;
      },
      get sessionCtx(): ExtensionContext | null {
        return sessionCtx;
      },
      get contextWindow() {
        return lookupContextWindow;
      },
    });

  createEventHandlers({
    get pins() {
      return selectionPins;
    },
    get served() {
      return servedGroups;
    },
    get activeGroup() {
      return selectionState.read()?.group ?? null;
    },
    set activeGroup(v) {
      selectionState.write({ group: v });
    },
    get cache() {
      return cache;
    },
    get cfg() {
      return cfg;
    },
    get curModel() {
      return turn().curModel;
    },
    set curModel(v) {
      turn().curModel = v;
    },
    get detectGroup() {
      return detectGroup;
    },
    get escalation() {
      return escalation;
    },
    get extDir() {
      return extDir;
    },
    get getM() {
      return getM;
    },
    get isLimited() {
      return isLimited;
    },
    get lastDynamicModel() {
      return turn().lastDynamicModel;
    },
    get load() {
      return load;
    },
    get loadCache() {
      return loadCache;
    },
    get pi() {
      return pi;
    },
    get rateLimitManager() {
      return rateLimitManager;
    },
    get recordOk() {
      return recordOk;
    },
    get registerGroupModels() {
      return registerGroupModels;
    },
    get router() {
      return router;
    },
    get saveCache() {
      return saveCache;
    },
    get scan() {
      return scan;
    },
    get sessionAnchorInit() {
      return sessionAnchorInit;
    },
    set sessionAnchorInit(v) {
      sessionAnchorInit = v;
    },
    get sessionCtx(): ExtensionContext | null {
      return sessionCtx;
    },
    set sessionCtx(v) {
      setSessionCtx(v);
    },
    get sessionStart() {
      return sessionStart;
    },
    set sessionStart(v) {
      sessionStart = v;
    },
    get statusUpdater() {
      return statusUpdater;
    },
    set statusUpdater(v) {
      statusUpdater = v;
    },
    get turnStart() {
      return turn().turnStart;
    },
    set turnStart(v) {
      turn().turnStart = v;
    },
    get turnSeq() {
      return turn().turnSeq;
    },
    set turnSeq(v) {
      turn().turnSeq = v;
    },
    // M3 (plan 2026-11-07-turn-latency-tool-time.md): the turn's model-stream
    // time, written by the orchestrator per finished stream, read and reset by
    // the turn handlers — so the latency sample measures the stream, not the
    // turn (tool and sub-call time inflated it).
    get turnStreamMs(): number {
      return turn().streamMs;
    },
    get turnStreamCount(): number {
      return turn().streamCount;
    },
    resetTurnStreams(): void {
      const t = turn();
      t.streamMs = 0;
      t.streamCount = 0;
    },
    get updateErrorStatusLine() {
      return updateErrorStatusLine;
    },
    get updateMetrics() {
      return updateMetrics;
    },
  });

  // The session's selection (docs/plans/2026-11-21-virtual-models-migration.md,
  // step 2): `router/dynamic` routes each request to a hidden group model.
  // The pin handoff exists before every consumer (the tools here, route()
  // registered after registerGroupProviders() below), so a pin set in a
  // turn reaches the next route().
  const selectionPins = createPinHandoff();
  const servedGroups = createServedGroups();

  createTools({
    get pins() {
      return selectionPins;
    },
    get cfg() {
      return cfg;
    },
    get cfgPath() {
      return cfgPath;
    },
    get fmtModel() {
      return fmtModel;
    },
    get getM() {
      return getM;
    },
    get load() {
      return load;
    },
    get pi() {
      return pi;
    },
    get resolve() {
      return resolve;
    },
  });

  createCommands({
    get LEADERBOARD_MODELS_URL() {
      return LEADERBOARD_MODELS_URL;
    },
    get served() {
      return servedGroups;
    },
    get pins() {
      return selectionPins;
    },
    get allDiscoveredRefs() {
      return allDiscoveredRefs;
    },
    get cache() {
      return cache;
    },
    get cacheManager() {
      return cacheManager;
    },
    get cfg() {
      return cfg;
    },
    get cfgPath() {
      return cfgPath;
    },
    get costMux() {
      return costMux;
    },
    get curModel() {
      return turn().curModel;
    },
    get effCost() {
      return effCost;
    },
    get fmtModel() {
      return fmtModel;
    },
    get formatBlocklist() {
      return formatBlocklist;
    },
    get getM() {
      return getM;
    },
    get getTopModels() {
      return getTopModels;
    },
    get getUsage() {
      return getUsage;
    },
    get isLimited() {
      return isLimited;
    },
    get limitSecs() {
      return limitSecs;
    },
    get load() {
      return load;
    },
    get lookupPrice() {
      return lookupPrice;
    },
    get lookupListPrice() {
      return metricsModule.lookupListPrice;
    },
    get pi() {
      return pi;
    },
    get rateLimitManager() {
      return rateLimitManager;
    },
    get resolve() {
      return resolve;
    },
    get router() {
      return router;
    },
    get scan() {
      return scan;
    },
    get sessionCtx(): ExtensionContext | null {
      return sessionCtx;
    },
    set sessionCtx(v) {
      setSessionCtx(v);
    },
    get sessionStart() {
      return sessionStart;
    },
  });

  // ── Config + Cache ─────────────────────────────────────────────────────

  function load(): void {
    // Log the active version once per process (first load). load() also
    // runs mid-turn from tools (resolve_model_group, update_model_metrics)
    // and on every session_start, so gating on routerVersion===null keeps
    // the log free of repeats while still emitting exactly once.
    if (routerVersion === null) {
      routerVersion = readRouterVersion();
      routerLog(`[router] pi-model-router v${routerVersion} loaded`);
    }
    // Layered config: embedded defaults → global user override → project override.
    // Deep-merge so users only specify the keys they want to change.
    const { config: layeredCfg, sources } = loadLayeredConfig(extDir, process.cwd(), routerLog);
    setLogLevel(layeredCfg.log_level);
    staticCfg = layeredCfg;
    // Snapshot BEFORE anything can add provider stubs into this object.
    staticContributions = collectStaticContributions(staticCfg);
    if (sources.length > 1) {
      routerLog(`[router] Config loaded from ${sources.length} layer(s): ${sources.join(' → ')}`);
    }

    // Try to load the dynamic configuration
    const dynamicConfigPath = path.join(stateDir, 'router-config.dynamic.json');
    let loadedFromDynamic = false;
    let loadResync: { droppedProviders: string[] } = { droppedProviders: [] };

    try {
      if (fs.existsSync(dynamicConfigPath)) {
        const dynamicCfg = JSON.parse(fs.readFileSync(dynamicConfigPath, 'utf-8')) as Config & {
          _dynamic?: {
            groups_fingerprint?: unknown;
            free_models_fingerprint?: unknown;
            exclude_fingerprint?: unknown;
          };
        };
        // Check whether the dynamic configuration is valid (has _dynamic metadata)
        if (dynamicCfg._dynamic && dynamicCfg.model_groups) {
          // Merge review 2026-11-01 (Important 3a): a snapshot whose stored
          // groups fingerprint does not match the current static model_groups
          // is stale — e.g. a pre-five-group-layout snapshot on upgrade, whose
          // old virtual groups would be registered into Pi and used for
          // routing until the background scan regenerates. Ignore it and use
          // the static config; the groups-drift check in dynamic-config-runner
          // regenerates the snapshot on the next scan. Snapshots predating the
          // fingerprint (undefined) are still accepted — the scan regenerates
          // them once (self-healing, PR #68).
          const storedGroupsFp = dynamicCfg._dynamic.groups_fingerprint;
          const storedFreeModelsFp = dynamicCfg._dynamic.free_models_fingerprint;
          const storedExcludeFp = dynamicCfg._dynamic.exclude_fingerprint;
          const staleGroups =
            typeof storedGroupsFp === 'string' &&
            storedGroupsFp !== staticGroupsFingerprint(staticCfg.model_groups);
          // Closed PR #103: configured free_models admit candidates into the
          // frozen group lists — a snapshot built before a free_models change
          // misses new candidates (openrouter/openrouter/free and `simple`,
          // live 2026-11-05). Same accept-undefined rule as the groups
          // fingerprint: legacy snapshots self-heal on the next scan.
          const staleFreeModels =
            typeof storedFreeModelsFp === 'string' &&
            storedFreeModelsFp !== staticFreeModelsFingerprint(staticCfg.providers);
          // 2026-11-16: the frozen group lists were built with the OLD exclude
          // rules, so an exclusion change leaves the excluded refs in them. The
          // rules themselves are current (resync key), but the file must not
          // contradict them. Same accept-undefined rule as the two above.
          const staleExclude =
            typeof storedExcludeFp === 'string' &&
            storedExcludeFp !== staticExcludeFingerprint(staticCfg.exclude);
          if (staleGroups || staleFreeModels || staleExclude) {
            routerLog(
              '[router] Stored router-config.dynamic.json has a stale fingerprint ' +
                '(static model_groups, configured free_models or exclude rules changed since ' +
                'it was built) — ignoring it and using the static config; the next scan ' +
                'regenerates the snapshot'
            );
          } else {
            // IMPORTANT: user-intent keys (exclude rules, timeout overrides,
            // rate-limit scheduling, delegation, the local-stream limiter, …)
            // must ALWAYS come from staticCfg — the dynamic config can contain
            // stale values if the user changed router-config.json or
            // router-config.user.json in the meantime. Without this re-sync,
            // editing any of these keys has no effect as long as a
            // router-config.dynamic.json exists on disk (the common steady
            // state). The whitelist is a single exported list,
            // DYNAMIC_CONFIG_RESYNC_KEYS (src/dynamic-config.ts), shared with
            // the write site in generateDynamicConfigNow — per-key rationale
            // lives there; DYNAMIC_CONFIG_MERGE_KEYS (providers, model_metrics,
            // gdpval_builtin) are pruned of static-removed entries (the
            // contribution snapshot is taken in load(), before any stub can
            // pollute it), then merged per entry, static winning. Final
            // v1.6.0 review I4: ollama_max_concurrent_streams
            // had been forgotten in both hand-maintained assignment blocks;
            // I5: the shared list + the data-driven staleness test keep the
            // next key from being forgotten the same way.
            loadResync = resyncDynamicFromStatic(dynamicCfg, staticCfg, staticContributions);
            cfg = dynamicCfg;
            loadedFromDynamic = true;
          }
        }
      }
    } catch (error) {
      errorLog(
        '[router] Error loading dynamic configuration, falling back to static config:',
        error
      );
    }

    // If there is no dynamic configuration, use the static one
    if (!loadedFromDynamic) {
      cfg = staticCfg;
    }

    // Review M2, 2026-10-07: a static `billing` field that a layer removed
    // since the last generation was pruned above — re-register exactly those
    // dropped providers as registry stubs so the provider keeps its
    // subscription billing until the next regeneration (up to 30 days away).
    // ONLY the dropped ones: stubbing every unknown provider at load time
    // would reorder tiered groups (subscription ahead of local) before the
    // first regeneration (regression caught by the ollama-fallback tests).
    if (loadResync.droppedProviders.length && sessionCtx?.modelRegistry) {
      const dropped = new Set(loadResync.droppedProviders);
      const refs: string[] = [];
      for (const m of sessionCtx.modelRegistry.getAvailable()) {
        if (dropped.has(m.provider)) refs.push(`${m.provider}/${m.id}`);
      }
      registerRegistryProviderStubs(cfg, refs);
    }

    // Task-type-balancing Phase 3: install the user's category→group
    // overrides (category_groups) into the classifier. ALWAYS from the
    // static layered config — like exclude/delegation this is user intent,
    // and category_groups is in DYNAMIC_CONFIG_RESYNC_KEYS so a stale
    // dynamic file can never shadow it either.
    setCategoryGroupMapping(staticCfg.category_groups);

    // Breaker tuning for classifier-path observations (review M2 of the
    // Phases 2-4 round): classifyPrompt has no Config in scope, so its
    // local-timeout observations resolve the user's provider_breaker
    // tuning here instead of the code defaults (module-level reference,
    // live on every load() — same pattern as setCategoryGroupMapping).
    setWatchdogBreakerTuning(resolveBreakerTuning(staticCfg.provider_breaker));

    // gdpval state lives in metrics.ts (single source of truth).
    // setConfig + setCache below populate it correctly, including self-healing
    // from cache.gdpval_scores when needed.

    // Initialize managers. The backoff schedules are cfg-backed (falling
    // back to the YAML defaults) so they can be tuned per environment — and
    // shrunk in integration tests to exercise the cooldown paths quickly
    // (the collapse-wait test needs sub-5s cooldowns, impossible with the
    // 60s/30s production minimums).
    const backoffSchedule = (cfg.backoff_minutes ?? _defaults.backoff_minutes).map(
      (m) => m * 60_000
    );
    const softBackoffSchedule = cfg.soft_backoff_ms ?? _defaults.soft_backoff_ms;
    rateLimitManager = new RateLimitManager(
      backoffSchedule,
      softBackoffSchedule,
      COST_MUX_AT_HIT,
      cache
    );
    discoveryManager = new DiscoveryManager(cfg, cache);
    // Always use staticCfg for metrics to ensure provider costs are available
    metricsModule.setConfig(staticCfg);
    // CRITICAL: load the model-map into the metrics module too. Without this,
    // metrics.ts's mapLookup() has an EMPTY modelMap, so the live /router
    // table (which uses metrics.lookupGdp via routing.ts) cannot resolve
    // vendor-prefixed models like zai-glm-5-2 → glm-5-2, and GLM-5-2
    // vanishes from the TUI even though generateDynamicConfig found it.
    metricsModule.loadModelMap(extDir);
    metricsModule.setCache(cache);
    // If a dynamic configuration was loaded and has its own gdpval_builtin,
    // add it (AFTER setConfig/setCache so it isn't overwritten)
    if (loadedFromDynamic && cfg.gdpval_builtin) {
      const currentScores = metricsModule.getGdpval();
      metricsModule.setGdpval({ ...currentScores, ...cfg.gdpval_builtin });
    }
    // Hand over the shared cache object; loadCache() fills it from disk
    // (review 2026-09-27).
    cacheManager = new CacheManager(stateDir, cache, process.cwd());
    // load() does not only run at boot: tools call it directly
    // (resolve_model_group, update_model_metrics) and EVERY session_start
    // fires it — including subagent sessions, which share this Router while a
    // parent turn is still running. The Router's turn fields (driving-model
    // pin, factual ref, turn boundary) live in the shared per-session store,
    // so the replacement drops none of them and no carry-over is needed.
    router = new Router(cfg, cache, rateLimitManager.getLimits(), routerTurnStates);
    // load() runs on every session_start (and other reload paths) and replaces
    // the Router instance wholesale, which drops its private sessionCtx field.
    // Without this, group resolution silently falls back to the stale on-disk
    // cache for the rest of the session instead of Pi's live model registry —
    // dynamic discovery would never actually engage. sessionCtx (the module-level
    // variable, set in session_start/session_shutdown) is the source of truth to
    // re-apply here; callers must never need to remember to redo this themselves.
    if (sessionCtx) router.setSessionCtx(sessionCtx);
    metricsModule.setCache(cache);
    // Loop detection's local model: a user pin (classifier.local.fallback) wins,
    // else the head of the derived local classifier chain (ADR-0025); none
    // disables the LLM leg. Resolved at call time so a scan's fresh probe
    // result is picked up without a reload.
    escalation.setClassifierModel(() => {
      const pins = localClassifierPins(cfg.classifier?.local);
      return pins.fallbackModel ?? resolveLocalClassifierChain(cache, cfg, pins).primary;
    });
  }

  function loadCache(): void {
    cacheManager.loadCache();
    metricsModule.setCache(cache);
    rateLimitManager.updateCache(cache);
    router?.updateCache(cache);
  }

  function saveCache(): void {
    cacheManager.saveCache(cache);
  }

  // ── Key Discovery ───────────────────────────────────────────────────────

  // NOTE (ADR-0022): key discovery was removed — pi owns credential
  // resolution (modelRegistry.getApiKeyForProvider); the router never
  // reads or writes Pi's credential store.

  load();
  metricsModule.loadModelMap(extDir);
  loadCache();
  registerGroupProviders();
  // Pi reads a virtual model's contextWindow once, at registration: only
  // now are the config loaded and the dispatch group's spec registered.
  // load() above assigned cfg; read through a closure like every other reader.
  const selectionGroups = (): Config['model_groups'] => cfg.model_groups ?? {};
  const dispatchGroup = dispatchGroupOf(selectionGroups());
  const selectionWindow = dispatchGroup ? groupContextWindow(dispatchGroup) : undefined;
  registerSelectionModel(pi, {
    groups: selectionGroups,
    pins: selectionPins,
    served: servedGroups,
    ...(selectionWindow ? { contextWindow: selectionWindow } : {}),
  });

  // Build the streaming orchestrator context once all helpers are defined.
  // Fields that change mid-session (cfg, cache) are passed as mutable object
  // references so the orchestrator always reads the current value.
  /** Whether `ref`'s provider sits behind an open circuit breaker (ADR-0026). */
  function isBreakerOpenFor(ref: string): boolean {
    const provider = ref.split('/')[0];
    if (!isProviderOpen(cache, provider)) return false;
    // Local providers keep ADR-0016's always-on watchdog; the kill switch
    // only ever disarms the cloud generalization (plan D8).
    return isLocalProviderName(provider) || resolveBreakerTuning(cfg.provider_breaker).cloudEnabled;
  }

  const buildOrchestratorContext = (): StreamOrchestratorContext => ({
    // NOTE: curModel is deliberately NOT passed here. It changes every turn;
    // a by-value field would snapshot a stale ref while looking like live
    // state. The orchestrator writes the current ref through
    // ctx.router.setCurModel (which hits the live Router instance) — the
    // former ctx.curModel field was write-only dead wiring (final v1.6.0
    // review minor #8).
    get activeGroup(): string | null {
      return selectionState.read()?.group ?? null;
    },
    set activeGroup(v) {
      selectionState.write({ group: v });
    },
    /**
     * Batches a request's selection-state writes into one branch entry,
     * committed when a stream opens (StreamOrchestratorContext.selectionBatch).
     */
    get selectionBatch(): { begin: () => void; end: () => void; commit: () => void } {
      return {
        begin: () => selectionState.beginBatch(),
        end: () => selectionState.endBatch(),
        commit: () => selectionState.commit(),
      };
    },
    get lastDynamicModel(): string {
      return turn().lastDynamicModel;
    },
    set lastDynamicModel(v) {
      turn().lastDynamicModel = v;
    },
    get runGroup(): string | null {
      return selectionState.read()?.runGroup ?? null;
    },
    set runGroup(v) {
      selectionState.write({ runGroup: v });
    },
    get runDriver(): string {
      return turn().runDriver;
    },
    set runDriver(v) {
      turn().runDriver = v;
    },
    get lastClassifiedCategory(): ClassificationResult['category'] | undefined {
      // The branch stores what a classifier wrote (the set is validated
      // upstream); the union cast keeps the orchestrator's contract.
      return selectionState.read()?.lastCategory as ClassificationResult['category'] | undefined;
    },
    set lastClassifiedCategory(v) {
      selectionState.write({ lastCategory: v });
    },
    /** ADR-0027 Phase 2: decision-log turn id `<session>#<seq>` of the current turn. */
    turnId: () => `${currentSessionId() || 'default'}#${turn().turnSeq}`,
    get sessionCtx(): ExtensionContext | null {
      return sessionCtx;
    },
    get cfg(): Config {
      return cfg;
    },
    get cache(): Cache {
      return cache;
    },
    // router/rateLimitManager/cacheManager are all reassigned by load() (F10
    // cooldown investigation, 2026-09-02) — load() runs on every session_start
    // AND on every resolve_model_group/update_model_metrics tool call and
    // /router slash-command invocation. A plain (non-getter) property here
    // freezes ctx.router to whichever Router instance existed at
    // buildOrchestratorContext() call time; every later load() call created a
    // NEW Router (wrapping a NEW, empty RateLimitManager Map) without updating
    // this ctx — only one of six load()-adjacent reassignment sites explicitly
    // re-synced streamOrchestrator.ctx.router. The other five left ctx.router
    // silently orphaned, pointing at a Map disconnected from the live
    // rateLimitManager. Result: ctx.isLimited(ref) (a closure that reads the
    // live module-level `rateLimitManager` variable) correctly reported a ref
    // as cooled down, but ctx.router.limitSecs(ref) read the stale, empty map
    // and always reported "0s remaining" — logged as the self-contradictory
    // "skipped, still in cooldown (0s remaining)". Worse, the total-cooldown-
    // collapse force-retry logic (ranks candidates by ctx.router.limitSecs to
    // force-retry the LEAST-cooled-down one) couldn't rank anything correctly
    // against a disconnected map, so it force-retried candidates that were
    // still genuinely rate-limited — the "running in circles" symptom. Getters
    // (matching the existing cfg/cache/activeGroup pattern above) make these
    // three always resolve the CURRENT module-level binding, eliminating the
    // whole staleness class instead of patching each load() call site.
    get router(): Router {
      return router;
    },
    get rateLimitManager(): RateLimitManager {
      return rateLimitManager;
    },
    get cacheManager(): CacheManager {
      return cacheManager;
    },
    escalation,
    // Pool logging for the stream-driving resolutions only (ADR-0027):
    // every ctx.resolve call here serves a candidate stream.
    resolve: resolveForStream,
    isLimited,
    clearLimit,
    tryStream,
    estimateContextTokens,
    getModelContextWindow,
    updateModelContextWindow,
    getEmptyResponseTimeout,
    getStallTimeout,
    getRateLimitWaitMaxMs,
    consumeWithDetection,
    isLocalProvider,
    localStreamLimit: () => localStreamLimit(),
    releaseLocalSlot: (ref: string): void => {
      if (isLocalProvider(ref) && localStreamsInFlight > 0) localStreamsInFlight--;
    },
    // M3: model-stream time of the current turn, sub-calls excluded (their
    // own session scope keeps them off the parent's accumulator).
    addTurnStreamMs: (ms: number): void => {
      if (!(ms > 0)) return;
      const t = turn();
      t.streamMs += ms;
      t.streamCount += 1;
    },
    // recordSoftFailure is no longer wired directly: every orchestrator
    // failure site goes through recordStreamFailure (review round 2,
    // Finding 1), which calls it internally for the soft path — one path,
    // one buffer, no bypass.
    recordOk,
    observeFailure,
    // Provider circuit breaker (ADR-0026, plan Phase 2): every soft failure
    // of a D1 evidence kind feeds the breaker. Local refs keep ADR-0016
    // parity (always observed, N=2); cloud refs only while the kill switch
    // (provider_breaker.enabled, default on) is on. Returns true only when
    // this failure newly OPENS the breaker, so the orchestrator narrates
    // once per open.
    observeProviderFailure: (ref: string, reason: string, detail?: string): boolean => {
      // A stream that threw while being consumed is a provider_error with the
      // thrown message as detail (ADR-0029); countsAsProviderEvidence then
      // decides on the text, so only connection/5xx-shaped throws count.
      const kind = (reason === 'stream_threw' ? 'provider_error' : reason) as ProviderEvidenceKind;
      if (
        kind !== 'empty_response' &&
        kind !== 'empty_timeout' &&
        kind !== 'stall_timeout' &&
        kind !== 'provider_error'
      )
        return false;
      const provider = ref.split('/')[0];
      const tuning = resolveBreakerTuning(cfg.provider_breaker);
      if (!isLocalProviderName(provider) && !tuning.cloudEnabled) return false;
      const newlyOpen = recordProviderFailure(cache, ref, kind, detail, Date.now(), tuning);
      if (newlyOpen) {
        warnLog(
          `[router] breaker: ${provider} looks wedged — skipping its models for ${wedgeCooldownText(cache, provider, tuning)}`
        );
      }
      return newlyOpen;
    },
    isBreakerOpen: isBreakerOpenFor,
    noteBreakerSkip: (ref: string) => recordBreakerSkip(cache, ref.split('/')[0]),
    wedgeCooldownText: (ref: string) =>
      wedgeCooldownText(cache, ref.split('/')[0], resolveBreakerTuning(cfg.provider_breaker)),
    recordStreamFailure,
    formatResetMsg,
    limitFreeDayCap,
    classifyPrompt,
    detectHintDirectly,
    getGroupForCategory,
    extractLastUserPrompt,
    extractLastAssistantSnippet,
    isCompactionTurn,
    lookupGdp,
    get skipReasons(): Map<string, string> {
      return skipReasons;
    },
    get localStreamsInFlight(): number {
      return localStreamsInFlight;
    },
  });

  const streamOrchestrator = new StreamOrchestrator(buildOrchestratorContext());

  // A /tree jump moves the session to another branch: the group route()
  // served last belongs to the branch left behind, so the footer falls back
  // to the new branch's stored pin until the next request.
  pi.on('session_tree', (_ev, ctx) => {
    servedGroups.forget(sessionIdOf(ctx));
  });

  pi.on('session_shutdown', (_ev, ctx) => {
    const id = sessionIdOf(ctx) ?? '';
    // Only THIS session's state goes: a child's shutdown must not wipe the
    // parent's turn model, group or category (plan 2026-11-07-session-keyed-turn-state.md).
    const remaining = liveSessions.end(id);
    sessionCtx = remaining;
    router.setSessionCtx(remaining);
    turnStates.reset(id);
    routerTurnStates.reset(id);
    // The selection layer's per-session records go with it: a pin the
    // session never routed again must not wait for a reused id.
    selectionPins.forget(id);
    servedGroups.forget(id);
    // lastClassifiedCategory is conversation state — it must not leak into the
    // next session's first 'continue' classification (PR #70 review); it goes
    // with the session's entry.
  });

  // Cleanup CostTracker on process exit. Registered inside the dedupe
  // guard below: the esbuild double-bundle hazard would otherwise stack one
  // exit listener per extension load (the suite printed
  // MaxListenersExceededWarning with 11 exit listeners; pinned by
  // test/exit-listener-dedupe.test.ts).
  // Signal handlers (final v1.6.0 review minor #10): previously a bare
  // process.exit(0) skipped pi's graceful shutdown, so the session_shutdown
  // saveCache() never ran on Ctrl-C. Persist synchronously before exiting
  // (best-effort), and dedupe the registration per process — the file's own
  // comments note the esbuild double-bundle hazard, which would otherwise
  // stack one handler per extension load.
  // Process-global dedupe flag (not part of any module's type surface —
  // the double-bundle hazard this guards against is exactly why it lives on
  // globalThis instead of module state).
  const signalCleanupFlag = globalThis as { __ROUTER_SIGNAL_CLEANUP__?: boolean };
  if (!signalCleanupFlag.__ROUTER_SIGNAL_CLEANUP__) {
    signalCleanupFlag.__ROUTER_SIGNAL_CLEANUP__ = true;
    process.on('exit', () => costTracker.destroy());
    const persistAndExit = (): never => {
      try {
        saveCache();
      } catch {
        // Best-effort: a failing save must not block exit.
      }
      process.exit(0);
    };
    process.on('SIGTERM', persistAndExit);
    process.on('SIGINT', persistAndExit);
  }

  // Export groupStream for testing
  const testHooks = defaultExport as unknown as {
    groupStream?: unknown;
    driveStream?: unknown;
  };
  testHooks.groupStream = streamOrchestrator.groupStream.bind(streamOrchestrator);
  testHooks.driveStream = streamOrchestrator.driveStream.bind(streamOrchestrator);
};

export default defaultExport;
