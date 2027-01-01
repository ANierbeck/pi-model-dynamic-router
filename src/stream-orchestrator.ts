/**
 * src/stream-orchestrator.ts — Streaming orchestration
 *
 * Extracted from index.ts (3656-line defaultExport closure) to break up the
 * god-object. groupStream (~430 lines) and driveStream (~950 lines) together
 * account for ~38% of index.ts and are the most complex functions in the
 * codebase — both are now methods of this class.
 *
 * Both functions close over a StreamOrchestratorContext (passed at construction
 * and updated on reload). Context fields that are reassigned mid-session (cfg,
 * cache) are passed as mutable object references, not copied, so the
 * orchestrator always reads the current value without needing a reload signal.
 *
 * helpers that are used by both streaming AND non-streaming code paths
 * (resolve, tryStream, isLimited, estimateContextTokens, etc.) remain in
 * index.ts and are passed as bound-call fields on the context.
 */
import type {
  Api,
  AssistantMessage,
  Model,
  Context,
  SimpleStreamOptions,
  ModelsSimpleStreamOptions,
  AssistantMessageEventStream,
} from '@earendil-works/pi-ai';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { SourceModelInfo } from './stream-driver.ts';
import type { Config, Cache } from './types.ts';
import { Router } from './routing.ts';
import type { SessionEscalation } from './escalation.ts';
import type { RateLimitManager } from './rate-limit.ts';
import type { CacheManager } from './cache.ts';
/** Bounded sleep helper — used by the wait-for-reset paths. */
const sleepMs = (ms: number): Promise<void> =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Per-candidate cancellation. Each stream attempt gets its own AbortSignal,
 * chained to the caller's (Ctrl-C still reaches the provider), so the router
 * can cancel exactly the candidate it gives up on.
 *
 * Without it an abandoned candidate was never told to stop: claude-bridge
 * only cancels its Claude Agent SDK query on options.signal abort, so every
 * discarded attempt ran to completion in the background — burning
 * subscription tokens for an answer nobody read and piling concurrent
 * queries onto the bridge's shared session (2026-09-27 afternoon: Claude
 * usage ~50% within one short debugging session).
 *
 * `abandon()` must only be called for a FAILED attempt. A successful
 * toolUse turn keeps the bridge's SDK query alive for the tool results;
 * aborting the winner would kill the tool loop.
 */
function openCandidateAttempt(options: SimpleStreamOptions | undefined): {
  options: SimpleStreamOptions;
  abandon: () => void;
} {
  const controller = new AbortController();
  const outer = options?.signal;
  const onOuterAbort = (): void => controller.abort(outer?.reason);
  if (outer) {
    if (outer.aborted) controller.abort(outer.reason);
    else outer.addEventListener('abort', onOuterAbort, { once: true });
  }
  return {
    options: { ...(options ?? {}), signal: controller.signal },
    abandon: (): void => {
      // Drop the chain listener so a long cascade doesn't accumulate one
      // listener per failed candidate on the caller's signal.
      outer?.removeEventListener('abort', onOuterAbort);
      if (!controller.signal.aborted)
        controller.abort(new Error('router abandoned this candidate'));
    },
  };
}

/**
 * Extracts the actual context window and requested tokens from an OpenRouter
 * (or compatible) overflow error detail JSON.
 *
 * Example detail:
 *   'prompt is too long: 400: {"message":"This endpoint's maximum context
 *    length is 196608 tokens. However, you requested about 197318 tokens...",
 *    "code":400}'
 *
 * Returns { actualContextWindow, requestedTokens } or null if the detail is
 * absent or unparseable (e.g. a non-JSON provider error).
 */
function extractContextWindowFromError(detail: string | undefined): {
  actualContextWindow: number;
  requestedTokens: number;
} | null {
  if (!detail) return null;
  // Patterns mirror pi-ai's isContextOverflow() OVERFLOW_PATTERNS for the
  // OpenRouter family ("maximum context length is X tokens"), extended to also
  // capture the requested-token count. No leading quote so this matches both
  // the raw JSON-quoted form and a plain-text provider message.
  const cwMatch = detail.match(/maximum context length is (\d+) tokens/);
  const reqMatch = detail.match(/requested about (\d+) tokens/);
  if (!cwMatch || !reqMatch) return null;
  const cw = parseInt(cwMatch[1], 10);
  const req = parseInt(reqMatch[1], 10);
  if (!cw || !req) return null;
  return { actualContextWindow: cw, requestedTokens: req };
}

import {
  type ClassificationOptions,
  type ClassificationResult,
  type FullClassificationResult,
  type HintClassificationResult,
  stripHintHead,
} from './content-classifier.ts';
import { localClassifierPins } from './classifier-local-probe.ts';
import {
  resolveShortModelName,
  stripRouterNarration,
  hintTargetMatches,
  normalizeHintName,
  realUserMessages,
  messageText,
  textOf,
} from './utils.ts';
import { rankHintCandidates, isRefUsable } from './hint-resolution.ts';
import { getFallbackGroup } from './routing.ts';
import { PROVIDER_MAP, isMetaRouterRef } from './providers.ts';
import { isExcluded } from './exclude.ts';
import { isFreeModelRef } from './metrics.ts';
import { isBlocked } from './model-blocklist.ts';
import { wedgeFixHint } from './provider-watchdog.ts';
import {
  breakerState,
  breakerEvidenceSummary,
  isLocalProviderName,
  resolveBreakerTuning,
} from './provider-breaker.ts';
import { isOllamaAvailable } from './ollama-utils.ts';
import {
  estimateInputTokens,
  COMPACTED_HISTORY_TOKENS,
  planOutputBudget,
} from './context-budget.ts';
import { appendRawLog, routerLog, warnLog, errorLog } from './logger.ts';
import { createAssistantMessageEventStream, getCurrentTools } from '@earendil-works/pi-ai';
import {
  pushStreamError,
  pushRouterInfoLogged,
  isExpectedTransientError,
} from './stream-driver.ts';
import {
  isOverflowErrorText,
  isOverflowDeltaText,
  isPaidCloudRateLimitFailure,
  isFreeTierDailyCapText,
  formatRateLimitBodyForLog,
  nextUtcMidnightMs,
  sanitizeForLog,
} from './detection.ts';
import { isOllamaProbablyDown } from './ollama-utils.ts';
import { inSubCall } from './subcall-scope.ts';
import { runInSession } from './turn-state.ts';
import { homedir } from 'node:os';
import {
  resolveClassifierLogConfig,
  writeCorrectionRecord,
  writeOutcomeRecord,
} from './classifier-decision-log.ts';

/**
 * Narration label for an empty response on a PAID cloud model: stopReason
 * 'stop', zero content, no error event, no reset time (live finding
 * 2026-10-03, claude-bridge). The provider reports no cause, so the label
 * states only the observable fact — for EVERY provider ref. Two earlier
 * guesses ("likely rate limit", then "likely subscription spend limit" for
 * bridge refs) were both unproven claims; the spend-limit one was disproved
 * the same day (the model streamed full answers minutes before and after
 * the empty turns), and an empty response carries no more evidence of a
 * rate limit on any other provider.
 */
function emptyResponseLabel(_ref: string): string {
  return 'empty response (no content, no error reported)';
}

/** Evidence phrase for the breaker-open narration (plan D6). Kinds collapse to one phrase when uniform. */
function breakerEvidencePhrase(summary: {
  count: number;
  spanMs: number;
  kinds: string[];
}): string {
  const KIND_PHRASE: Record<string, string> = {
    empty_response: 'returned empty responses',
    empty_timeout: 'timed out with no response',
    stall_timeout: 'stalled mid-stream',
    provider_error: 'reported provider errors',
  };
  const phrase =
    summary.kinds.length === 1 ? (KIND_PHRASE[summary.kinds[0]] ?? 'failed') : 'failed';
  const secs = Math.max(1, Math.round(summary.spanMs / 1000));
  return `${summary.count} distinct model(s) ${phrase} within ${secs} s`;
}

/**
 * The one narration per breaker open (plan D6): provider, evidence, cooldown,
 * GENERIC fix hint — local providers keep ADR-0016's restart advice, cloud
 * ones get the "check the provider/extension" wording. No provider-specific
 * advice in code (ADR-0025 class A).
 */
function narrateBreakerOpen(
  ctx: StreamOrchestratorContext,
  proxy: AssistantMessageEventStream,
  ref: string
): void {
  const provider = ref.split('/')[0];
  const summary = breakerEvidenceSummary(
    ctx.cache,
    provider,
    Date.now(),
    resolveBreakerTuning(ctx.cfg.provider_breaker)
  );
  const evidence = summary ? breakerEvidencePhrase(summary) : 'several distinct models failed';
  const hint = isLocalProviderName(provider)
    ? wedgeFixHint(provider)
    : 'check the provider/extension (e.g. reload the session); the breaker clears on the next success';
  routerLog(
    `[router] ${provider} looks wedged: ${evidence} — skipping its models for ${ctx.wedgeCooldownText(ref)}`
  );
  pushRouterInfoLogged(
    proxy,
    `> [router] ${provider} looks wedged: ${evidence}. Skipping ${provider} models for ${ctx.wedgeCooldownText(ref)}. Fix: ${hint}.\n\n`
  );
}

// ── Context interface ───────────────────────────────────────────────────────

export interface StreamOrchestratorContext {
  // Mutable session state
  activeGroup: string | null;
  /**
   * Batches a request's selection-state writes into one branch entry:
   * begin/end nest (a walk inside a walk joins the batch), commit appends
   * the folded state when a stream opens (recordServedRef), the outermost
   * end appends what changed after that.
   */
  selectionBatch: { begin(): void; end(): void; commit(): void };
  lastDynamicModel: string;
  /**
   * The agent run's group and the model the run was meant to be driven by, set
   * when a turn is classified (or pinned). A tool follow-up step reads them to
   * stay in the run's group. Optional so a ctx without run memory behaves as it
   * did before: the follow-up falls back to the `simple` pool.
   */
  runGroup?: string | null;
  runDriver?: string | undefined;
  lastClassifiedCategory: ClassificationResult['category'] | undefined;
  sessionCtx: ExtensionContext | null;
  // Core objects (updated on config reload)
  cfg: Config;
  cache: Cache;
  router: Router;
  escalation: SessionEscalation;
  rateLimitManager: RateLimitManager;
  cacheManager: CacheManager;

  // Helpers used by both streaming and non-streaming code — defined in index.ts
  resolve: (name: string) => { selected: string; candidates: string[] } | null;
  isLimited: (ref: string) => boolean;
  clearLimit: (ref: string) => void;
  tryStream: (
    ref: string,
    context: Context,
    options: SimpleStreamOptions | undefined
  ) => Promise<{ stream: AssistantMessageEventStream; ref: string } | null>;
  estimateContextTokens: (context: Context) => number;
  getModelContextWindow: (ref: string) => number | null;
  /**
   * Updates the model registry with a discovered context window so future
   * requests skip this model for the current context size without needing a
   * fresh error. Mutates the registry entry in-place.
   */
  updateModelContextWindow: (ref: string, cw: number) => void;
  getEmptyResponseTimeout: (ref: string) => number;
  getStallTimeout: (ref: string) => number;
  /** Max ms to wait for a rate-limited model with a known, near reset (0 = off). */
  getRateLimitWaitMaxMs: () => number;
  consumeWithDetection: (
    stream: AssistantMessageEventStream,
    proxy: AssistantMessageEventStream,
    emptyResponseTimeoutMs: number,
    stallTimeoutMs: number,
    ref: string,
    hasTools: boolean
  ) => Promise<{ ok: boolean; reason?: string; resetAtMs?: number; detail?: string | undefined }>;
  isLocalProvider: (ref: string) => boolean;
  localStreamLimit: () => number;
  releaseLocalSlot: (ref: string) => void;
  /**
   * M3 (plan 2026-11-07-turn-latency-tool-time.md): book one finished model
   * stream's duration into the current turn. `turn_end` uses the sum as the
   * per-model latency sample instead of the whole turn, which used to include
   * every tool run and delegation sub-call.
   */
  addTurnStreamMs: (ms: number) => void;
  recordOk: (ref: string) => void;
  /** Feeds a failure text into the learned blocklist (ADR-0008). */
  observeFailure: (ref: string, failureText: string) => void;
  /**
   * Provider circuit breaker (ADR-0026 / plan
   * docs/plans/2026-10-06-provider-circuit-breaker.md): feeds a soft
   * failure of `ref` (a D1 evidence reason: empty_response, empty_timeout,
   * stall_timeout, provider_error — non-evidence reasons are ignored) to the
   * breaker. Returns true only when this failure newly OPENS the provider's
   * breaker, so the caller narrates once per open. Replaces the local-only
   * observeLocalTimeout seam of ADR-0016 (the classifier path keeps its own
   * local-only call).
   */
  observeProviderFailure: (ref: string, reason: string, detail?: string) => boolean;
  /** True while the ref's provider breaker is open (any provider — the generalized pre-flight skip, plan D3/D4). */
  isBreakerOpen: (ref: string) => boolean;
  /** Counts a pre-flight breaker skip as an avoided hop (plan D6/D7 persisted stats). */
  noteBreakerSkip: (ref: string) => void;
  /** Cooldown of the provider's current open, e.g. "5 min"; valid right after observeProviderFailure returned true. */
  wedgeCooldownText: (ref: string) => string;
  recordStreamFailure: (
    ref: string,
    reason: string,
    resetAtMs?: number,
    errorText?: string
  ) => { hardLimited: boolean };
  formatResetMsg: (ref: string, resetAtMs: number | undefined) => string;
  /**
   * OpenRouter free-models-per-day cap (account-wide, live finding
   * 2026-10-03): sets a hard cooldown until `untilMs` on every
   * openrouter/*:free ref — both in the current candidate list and the
   * discovery cache — WITHOUT recording session errors (the siblings are
   * consequences of one account-level event, not separate failures).
   * Returns how many refs were limited, for the router log line.
   */
  limitFreeDayCap?: (candidates: string[], untilMs: number) => number;
  // Classification helpers
  classifyPrompt: (
    prompt: string,
    opts: ClassificationOptions
  ) => Promise<FullClassificationResult>;
  /** ADR-0027 Phase 2: decision-log turn id minted for the current turn.
   * Optional: a ctx without it logs records with turn null. */
  turnId?: () => string;
  detectHintDirectly: (prompt: string) => HintClassificationResult | null;
  getGroupForCategory: (category: string, cfg?: Config) => string;
  // Context helpers
  extractLastUserPrompt: (context: Context) => string | undefined;
  extractLastAssistantSnippet: (context: Context) => string | undefined;
  isCompactionTurn: (context: Context) => boolean;
  lookupGdp: (ref: string) => number | null;
  // Module-level state (written by tryStream; read by driveStream)
  skipReasons: Map<string, string>;
  localStreamsInFlight: number;
}

// ── Orchestrator ───────────────────────────────────────────────────────────

/**
 * Records the ref a stream was opened on as THE TURN's model state (curModel,
 * active group, lastDynamicModel). A router-internal sub-call (src/
 * subcall-scope.ts) is the turn's own tool work, not a model switch: letting it
 * record here made the next tool follow-up step start on the cheap reader model
 * (live incident 2026-11-03) and booked the main model's turn_end success to
 * the reader (health, breaker, metrics). Every stream-opening path of
 * driveStream goes through this one function.
 */
function recordServedRef(ctx: StreamOrchestratorContext, ref: string, groupName?: string): void {
  if (inSubCall()) return;
  ctx.router.setCurModel(ref);
  ctx.lastDynamicModel = ref;
  // Step 5 (owner decision 2026-11-21): a stream writes the branch state's
  // `group` — the group whose candidate walk opened it. That is the walk's
  // group, not the served model's: candidates merged in from fallback_groups
  // walk under the primary group's name; only the all-failed cascade walks a
  // fallback group under its own name. The main walk records after tryStream
  // returned a stream (a walk that opens nothing keeps the previous group);
  // the breaker probe and the cooldown collapse record before their
  // tryStream. The per-group compaction budget and the decision log's
  // previous-turn group read it, so both survive a restart. An unchanged
  // group appends nothing (createSelectionStateSource).
  if (groupName) ctx.activeGroup = groupName;
  // A stream opened: the request's state goes on the branch now, not when
  // the answer ends — a process that dies mid-answer keeps it.
  ctx.selectionBatch.commit();
}

/** Pi's isContextOverflow rejects a message that also reads like a rate limit. */
const quotable = (detail: string | undefined): boolean =>
  !!detail && !/rate limit|too many requests/i.test(detail);

export class StreamOrchestrator {
  constructor(public ctx: StreamOrchestratorContext) {}

  /**
   * Requests whose walk saw something compacting would fix: a window skip it
   * would open, or an overflow a provider reported. Keyed by the proxy stream,
   * which the fallback and larger-model recursions share.
   */
  private readonly compactionUnlocks = new WeakSet<AssistantMessageEventStream>();

  // ── tool follow-up ──────────────────────────────────────────────────────

  /**
   * Remember which group (and intended driver) the current agent run belongs to,
   * so its tool follow-up steps stay there. A router sub-call is the turn's own
   * tool work, not a run of its own (src/subcall-scope.ts).
   */
  private rememberRun(group: string, driver: string): void {
    if (inSubCall()) return;
    this.ctx.runGroup = group;
    this.ctx.runDriver = driver;
  }

  /** A new, non-follow-up turn starts without a run until classification names one. */
  private clearRun(): void {
    if (inSubCall()) return;
    this.ctx.runGroup = null;
    this.ctx.runDriver = '';
  }

  /**
   * The group a turn falls back to when it has no run of its own: `simple`,
   * or any other non-dynamic group when `simple` is gone. Null when none
   * resolves.
   */
  private resolveBaseGroup(): {
    group: string;
    res: { candidates: string[]; selected: string };
  } | null {
    const simple = this.ctx.resolve('simple');
    if (simple) return { group: 'simple', res: simple };
    const alt = Object.keys(this.ctx.cfg.model_groups).find(
      (k) => this.ctx.cfg.model_groups[k].method !== 'dynamic'
    );
    const res = alt ? this.ctx.resolve(alt) : null;
    return alt && res ? { group: alt, res } : null;
  }

  /** Candidates of the group's `fallback_groups` (one level deep) that `own` does not already hold. */
  private fallbackGroupCandidates(group: string, own: readonly string[]): string[] {
    const seen = new Set<string>(own);
    const out: string[] = [];
    for (const fbGroup of this.ctx.cfg.model_groups[group]?.fallback_groups ?? []) {
      const fbRes = this.ctx.resolve(fbGroup);
      if (!fbRes) continue;
      for (const ref of fbRes.candidates) {
        if (!seen.has(ref)) {
          seen.add(ref);
          out.push(ref);
        }
      }
    }
    return out;
  }

  /**
   * Group and candidate order of a tool follow-up step (last message is a
   * toolResult). A run that started in a group of its own continues there:
   * the driver first once its cooldown is over, then the model currently
   * serving, the run group's candidates, and its fallback groups. A `simple` run
   * — or a ctx that remembers no run — keeps the former order: current model,
   * then the `simple` pool (any other non-dynamic group when `simple` is gone).
   */
  /**
   * Whether a model can be tried right now: not on a rate-limit cooldown and
   * its provider breaker is closed. The one definition behind every "put the
   * previous model first" decision (tool follow-up driver, continue turn).
   */
  private usableNow(ref: string): boolean {
    return !this.ctx.isLimited(ref) && !this.ctx.isBreakerOpen(ref);
  }

  /**
   * A `continue` turn means "nothing new, keep going": the previous model
   * leads the candidate list so a ranking change between two turns does not
   * switch models on a cold prompt cache (docs/plans/2026-10-26-continue-
   * keeps-model.md; owner decisions 2026-11-07: only `continue`, kept past
   * any quality gap). Only when the model is a candidate of the inherited
   * group (its fallback groups included — it may be serving from one) and
   * usable now; the rest of the list stays the group's ranking, so the
   * failure cascade is unchanged. Never in an escalated session (the user
   * asked for a stronger group) and never inside a router-internal sub-call.
   */
  private previousModelToKeep(
    classification: ClassificationResult,
    candidates: string[]
  ): string | undefined {
    // The first prompt of a session has no previous model ('' is never a candidate).
    const previous = this.ctx.lastDynamicModel;
    if (
      !classification.inheritedFromContinue ||
      inSubCall() ||
      this.ctx.escalation.level !== 'standard' ||
      !candidates.includes(previous) ||
      !this.usableNow(previous)
    ) {
      return undefined;
    }
    return previous;
  }

  private planToolFollowUp(context: Context): { group: string; candidates: string[] } {
    const { lastDynamicModel: current } = this.ctx;
    const runGroup = this.ctx.runGroup;
    if (runGroup && runGroup !== 'simple') {
      const res = this.ctx.resolve(runGroup);
      if (res) {
        const driver = this.ctx.runDriver;
        const driverFirst = driver && this.usableNow(driver) ? driver : undefined;
        const ordered = [
          ...(driverFirst ? [driverFirst] : []),
          current,
          ...res.candidates,
          ...this.fallbackGroupCandidates(runGroup, res.candidates),
        ];
        return {
          group: runGroup,
          candidates: this.withoutFreeTier([...new Set(ordered)], context, driverFirst),
        };
      }
    }
    const base = this.resolveBaseGroup();
    if (!base) throw new Error('No fallback model for tool follow-up');
    const { group, res } = base;
    return { group, candidates: [current, ...res.candidates.filter((r) => r !== current)] };
  }

  /**
   * With tools in the context a free-tier model or a meta-router cannot be
   * trusted to continue a tool loop (the run's group is not `simple`, so it was
   * not meant to run there). Free means what the rest of the router means by it
   * — `:free` tag, `free_models`, discovered price 0 — not a model list
   * (ADR-0025); local models stay. The run's own driver stays too: a pinned or
   * group-selected free model is where the run deliberately started. Fail-open:
   * when nothing else is left, keep the list.
   */
  private withoutFreeTier(refs: string[], context: Context, keep?: string): string[] {
    if (getCurrentTools(context.messages).length === 0) return refs;
    const { cfg, cache } = this.ctx;
    const kept = refs.filter(
      (ref) =>
        ref === keep ||
        this.ctx.isLocalProvider(ref) ||
        (!isMetaRouterRef(ref) && !isFreeModelRef(ref, cfg.providers, cache.available_models))
    );
    return kept.length > 0 ? kept : refs;
  }

  // ── groupStream ─────────────────────────────────────────────────────────

  /**
   * Entry point of every group provider. Pi sets `options.sessionId` on each
   * stream call; running the whole turn (including its async work) inside that
   * session keeps the per-session turn state (src/turn-state.ts) the session's
   * own — an in-process subagent stream no longer reads or overwrites the
   * parent's turn model and category. Without a session id the ambient one
   * stays (a stream opened from inside a handler).
   */
  groupStream(
    model: Model<Api>,
    context: Context,
    options?: SimpleStreamOptions
  ): AssistantMessageEventStream {
    return runInSession(options?.sessionId, () => this.openGroupStream(model, context, options));
  }

  private openGroupStream(
    ...[model, context, options]: Parameters<StreamOrchestrator['groupStream']>
  ): AssistantMessageEventStream {
    const { cfg, cache, router } = this.ctx;
    const groupName = model.id;
    const g = cfg.model_groups[groupName];
    const isDynamic = g?.method === 'dynamic';
    const sourceModel: SourceModelInfo = { provider: model.provider, id: model.id, api: model.api };

    if (!isDynamic) {
      const res = this.ctx.resolve(groupName);
      if (!res) throw new Error(`No available models for group "${groupName}"`);
      const proxy = createAssistantMessageEventStream();
      const candidates = [...res.candidates];
      // Cost tracking moved to turn_end (2026-09-27, review I2): the old
      // selection-time call passed hardcoded 1000/500 tokens — fabricated
      // audit data. Only completed turns with REAL provider-reported usage
      // are tracked now.
      // Fire-and-forget by design: driveStream never rejects (see its doc).
      void this.driveStream(
        proxy,
        candidates,
        context,
        options,
        undefined,
        groupName,
        undefined,
        sourceModel
      );
      return proxy;
    }

    // Dynamic group
    const proxy = createAssistantMessageEventStream();
    // One selection-state entry per request: the writes before the walk
    // (run cleared, category, run group) join the walk's batch, and the
    // served-ref record commits it when a stream opens. Begun here, inside
    // the session scope, and ended in the chain's finally (same scope).
    this.ctx.selectionBatch.begin();
    void (async (): Promise<void> => {
      let candidates: string[];
      let dynamicLabel: string | undefined;
      let resolvedGroup: string | undefined;
      try {
        const prompt = this.ctx.extractLastUserPrompt(context);
        const lastMsg = context.messages[context.messages.length - 1];
        const isToolFollowUp =
          lastMsg?.role === 'toolResult' &&
          !!this.ctx.lastDynamicModel &&
          !this.ctx.detectHintDirectly(prompt ?? '');
        if (isToolFollowUp) {
          const plan = this.planToolFollowUp(context);
          const followUpGroup = plan.group;
          candidates = plan.candidates;
          await this.driveStream(
            proxy,
            candidates,
            context,
            options,
            undefined,
            followUpGroup,
            undefined,
            sourceModel
          );
          return;
        }
        // A new turn: no run until classification (or a pin) names one, so a
        // classification that throws cannot leave the previous run behind.
        this.clearRun();

        const lastAssistantSnippet = this.ctx.extractLastAssistantSnippet(context);
        const previousUserMessage = this.extractPreviousUserMessage(context);
        // Compaction continuity decides by the last model's REAL window
        // (TODO I5, plan 2026-11-07-compaction-continuity); the window and the
        // token estimate are only read on a compaction turn, so they are
        // computed lazily below and the per-turn cost of every ordinary
        // classification stays unchanged.
        const isCompaction = this.ctx.isCompactionTurn(context);
        const classifyOpts: ClassificationOptions = {
          allowCloudChain: cfg.classifier?.cloud?.enabled === true,
          escalateLowConfidence: cfg.classifier?.cloud?.escalate_low_confidence === true,
          cfg,
          cache,
          persistCache: () => this.ctx.cacheManager.saveCache(),
          notify: (message) => this.ctx.sessionCtx?.ui.notify(message, 'warning'),
          // The cloud chain uses pi's own model registry (completeSimple) so pi
          // owns auth + provider HTTP — the user's keys live in pi's auth store,
          // not router-config.json, so the router must NOT roll its own key
          // resolution / HTTP client. findModel resolves a ref to a pi Model;
          // completeSimple runs the one-shot call.
          findModel: (ref: string) => {
            const registry = this.ctx.sessionCtx?.modelRegistry;
            if (!registry) return undefined;
            const i = ref.indexOf('/');
            if (i === -1) return undefined;
            return registry.find(ref.slice(0, i), ref.slice(i + 1));
          },
          completeSimple: (
            model: Model<Api>,
            ctx: Context,
            options?: ModelsSimpleStreamOptions
          ) => {
            // completeSimple is on the private ModelRuntime (registry.runtime),
            // not the public ModelRegistry facade — same reach-through pattern
            // hostStreamSimple (src/stream-proxy.ts) uses for streamSimple
            // (verified against pi 1.5.0).
            const registry = this.ctx.sessionCtx?.modelRegistry;
            const runtime = (
              registry as unknown as {
                runtime?: {
                  completeSimple?: (
                    model: Model<Api>,
                    ctx: Context,
                    options?: ModelsSimpleStreamOptions
                  ) => Promise<AssistantMessage>;
                };
              }
            )?.runtime;
            // Pinned contract (test/orchestrator-hint-wiring.test.ts):
            // undefined — NOT a throw — when the runtime or the method is
            // missing, so a host interop mismatch stays inert.
            return runtime?.completeSimple?.(model, ctx, options);
          },
          // Bug 2026-10-06: findModel resolving a ref only proves pi's catalog
          // knows its shape, not that the provider has credentials — an
          // unconfigured provider (e.g. openrouter with no key) still
          // resolved and failed inside completeSimple on every candidate,
          // every classification. hasConfiguredAuth IS on the public
          // ModelRegistry facade (unlike completeSimple).
          hasConfiguredAuth: (model: Model<Api>) => {
            const registry = this.ctx.sessionCtx?.modelRegistry;
            // typeof guard mirrors dynamic-config-runner: a future pi
            // version dropping the facade method fails OPEN, not with a
            // TypeError that would silently degrade cloud classification.
            return typeof registry?.hasConfiguredAuth === 'function'
              ? Boolean(registry.hasConfiguredAuth(model))
              : true;
          },
          context: {
            lastAssistantSnippet,
            previousUserMessage,
            lastCategory: this.ctx.lastClassifiedCategory,
            lastModel: this.ctx.lastDynamicModel || undefined,
            isCompaction,
            lastModelContextWindow:
              isCompaction && this.ctx.lastDynamicModel
                ? this.ctx.getModelContextWindow(this.ctx.lastDynamicModel)
                : null,
            contextTokens: isCompaction ? estimateInputTokens(context) : undefined,
            lastModelLimited: this.ctx.lastDynamicModel
              ? this.ctx.isLimited(this.ctx.lastDynamicModel)
              : false,
          },
        };
        // The local model(s) are derived inside classifyPrompt from cache
        // (ADR-0025); only the user's optional pins are passed.
        Object.assign(classifyOpts, localClassifierPins(cfg.classifier?.local));
        // Cloud ref is NOT ollama-stripped — findModel needs the full
        // "provider/id" form to resolve it against pi's model registry.
        if (cfg.classifier?.cloud?.model)
          classifyOpts.pinnedCloudModel = cfg.classifier.cloud.model;
        // User-configured cloud candidates: replace the automatic chain.
        if (cfg.classifier?.cloud?.candidates)
          classifyOpts.cloudCandidates = cfg.classifier.cloud.candidates;

        // ADR-0027 Phase 2: mint the turn id for the decision log.
        const turnId = this.ctx.turnId?.() ?? null;
        classifyOpts.turn = turnId;
        const prevGroupAtTurnStart = this.ctx.activeGroup ?? null;
        // The turn a group HINT corrects is the PREVIOUS one (ADR-0027 Phase 2,
        // DecisionCorrectionRecord.prevTurn). Turn numbers restart per process,
        // so on turn #1 there is no previous turn to join against, even when
        // the branch carries a served group from an earlier process.
        const prevTurnSeq = Number(turnId?.split('#')[1] ?? 0) - 1;
        const classification = await this.ctx.classifyPrompt(prompt ?? '', classifyOpts);
        // A user pin decides the model, not the category: the turn's content
        // still has one, and that is what the next unpinned turn inherits.
        const contentClassification = await this.classifyBehindPin(
          classification,
          prompt ?? '',
          classifyOpts
        );

        if ('category' in contentClassification) {
          if (!inSubCall()) this.ctx.lastClassifiedCategory = contentClassification.category;
        }

        // ADR-0027 Phase 2: a group HINT corrects the previous turn's route;
        // a model HINT (MHINT) is the turn's outcome pin.
        if ('hintType' in classification) {
          const log = resolveClassifierLogConfig(cfg.classifier?.log);
          if (log) {
            const turn = turnId ?? null;
            if (classification.hintType === 'group') {
              const toGroup = classification.hintTarget;
              if (prevGroupAtTurnStart && prevGroupAtTurnStart !== toGroup && prevTurnSeq > 0) {
                try {
                  writeCorrectionRecord(
                    {
                      turn,
                      prevTurn: turn ? `${turn.split('#')[0]}#${prevTurnSeq}` : null,
                      from: { group: prevGroupAtTurnStart, ref: this.ctx.lastDynamicModel || null },
                      to: { group: toGroup, ref: null },
                    },
                    homedir(),
                    log
                  );
                } catch {
                  /* fail-open */
                }
              }
            } else if (classification.hintType === 'model') {
              try {
                writeOutcomeRecord(
                  { turn, ref: classification.hintTarget, via: 'mhint', outcome: 'ok', ms: 0 },
                  homedir(),
                  log
                );
              } catch {
                /* fail-open */
              }
            }
          }
        }
        // HINT override
        if ('hintType' in classification) {
          if (classification.hintType === 'group') {
            const res = this.ctx.resolve(classification.hintTarget);
            if (res) {
              const hintSeen = new Set<string>(res.candidates);
              const hintFallbacks =
                cfg.model_groups[classification.hintTarget]?.fallback_groups ?? [];
              for (const fbGroup of hintFallbacks) {
                const fbRes = this.ctx.resolve(fbGroup);
                if (!fbRes) continue;
                for (const ref of fbRes.candidates) {
                  if (!hintSeen.has(ref)) {
                    hintSeen.add(ref);
                    res.candidates.push(ref);
                  }
                }
              }
              candidates = [...res.candidates];
              if (!inSubCall()) this.ctx.lastDynamicModel = res.selected;
              this.rememberRun(classification.hintTarget, res.selected);
              dynamicLabel = `HINT: ${classification.hintTarget} → ${res.selected}`;
              const logLine = `${new Date().toISOString()}  ${dynamicLabel}  "${(prompt ?? '').slice(0, 80).replace(/\n/g, ' ')}"`;
              appendRawLog(logLine);
              // Cost tracking moved to turn_end (review I2 — hardcoded
              // 1000/500 here were fabricated audit data).
              await this.driveStream(
                proxy,
                candidates,
                context,
                options,
                dynamicLabel,
                classification.hintTarget,
                undefined,
                sourceModel
              );
              return;
            }
            const hintedGroup = cfg.model_groups[classification.hintTarget];
            if (hintedGroup?.method === 'dynamic') {
              routerLog(
                `[dynamic] HINT targets the dynamic group itself — falling through to normal classification: ${classification.hintTarget}`
              );
            } else {
              routerLog(`[dynamic] HINT group not found: ${classification.hintTarget}`);
            }
          } else if (classification.hintType === 'model') {
            const shortName = classification.hintTarget;
            let hintSiblings: string[] = [];
            const bareName = shortName.includes('/')
              ? shortName.slice(shortName.lastIndexOf('/') + 1)
              : shortName;
            const matches: string[] = [];
            const addMatch = (ref: string): void => {
              if (ref && !matches.includes(ref)) matches.push(ref);
            };
            // Exact match first, then separator-normalized second chance
            // (2026-09-20: "zai-glm-5.3"/"zai-glm-5_3" must resolve to
            // "zai-glm-5-3" — exact-only matching made every HINT variant
            // fail with "not found; using as-is").
            const namesMatch = (ref: string): boolean =>
              ref === shortName ||
              ref.endsWith('/' + bareName) ||
              hintTargetMatches(shortName, ref);
            for (const ref of router.allDiscoveredRefs()) {
              if (namesMatch(ref)) addMatch(ref);
            }
            if (this.ctx.sessionCtx?.modelRegistry) {
              const knownProviders = new Set<string>([
                ...Object.keys(PROVIDER_MAP),
                ...Object.keys(cfg.providers ?? {}),
                ...router.allDiscoveredRefs().map((ref) => ref.split('/')[0]),
              ]);
              const normalizedBare = normalizeHintName(bareName);
              for (const provider of knownProviders) {
                const model =
                  this.ctx.sessionCtx.modelRegistry.find(provider, bareName) ??
                  (normalizedBare !== bareName
                    ? this.ctx.sessionCtx.modelRegistry.find(provider, normalizedBare)
                    : undefined);
                if (model) addMatch(`${provider}/${model.id}`);
              }
            }
            if (!matches.length) {
              const allGroupModels: string[] = [];
              for (const [groupName] of Object.entries(cfg.model_groups)) {
                try {
                  const { models } = router.getTopModels(groupName, 100);
                  for (const item of models) allGroupModels.push(item.ref);
                } catch {
                  /* ignore */
                }
              }
              const viaGroups = resolveShortModelName(bareName, allGroupModels);
              if (viaGroups) {
                addMatch(viaGroups);
                routerLog(
                  `[dynamic] HINT: resolved "${shortName}" to "${viaGroups}" via group scan`
                );
              }
            }
            if (matches.length) {
              const ranked = await rankHintCandidates(
                matches,
                cfg.model_groups,
                this.ctx.sessionCtx?.modelRegistry,
                this.ctx.lookupGdp,
                (unusable) =>
                  routerLog(
                    `[dynamic] HINT: skipping unusable refs (no handler/credentials): ${unusable.join(', ')}`
                  )
              );
              if (
                shortName.includes('/') &&
                matches.includes(shortName) &&
                (await isRefUsable(shortName, cfg.model_groups, this.ctx.sessionCtx?.modelRegistry))
              ) {
                hintSiblings = [shortName, ...ranked.filter((r) => r !== shortName)];
              } else {
                hintSiblings = ranked;
              }
              candidates = [...hintSiblings];
              const isExplicitHint = classification.origin !== 'auto';
              if (isExplicitHint) {
                candidates.forEach((ref) => this.ctx.clearLimit(ref));
              }
              if (this.ctx.sessionCtx?.modelRegistry) {
                const availableModels = this.ctx.sessionCtx.modelRegistry
                  .getAvailable()
                  .map((m) => `${m.provider}/${m.id}`)
                  .filter((ref) => {
                    if (isBlocked(cache, ref)) return false;
                    if (!cfg.exclude) return true;
                    return !isExcluded(ref, { rules: cfg.exclude, cfg, cache });
                  });
                const sortedByGdpval = [...availableModels].sort((a, b) => {
                  const gA = this.ctx.lookupGdp(a) ?? 0;
                  const gB = this.ctx.lookupGdp(b) ?? 0;
                  return gB - gA;
                });
                const fallbackPool = sortedByGdpval.filter((ref) => !candidates.includes(ref));
                const fallbackUsability = await Promise.all(
                  fallbackPool.map((ref) =>
                    isRefUsable(ref, cfg.model_groups, this.ctx.sessionCtx?.modelRegistry)
                  )
                );
                const fallbackCandidates = fallbackPool
                  .filter((_, i) => fallbackUsability[i])
                  .slice(0, 5);
                if (fallbackCandidates.length) {
                  routerLog(`[dynamic] HINT fallback candidates: ${fallbackCandidates.join(', ')}`);
                  candidates.push(...fallbackCandidates);
                }
              }
              if (!inSubCall()) this.ctx.lastDynamicModel = hintSiblings[0];
              // MHINT (not HINT): the router's OWN model-hint narration must
              // never collide with the user's reserved "HINT:" channel —
              // quoted narration re-read as a fresh HINT locked a session
              // into one model for hours (2026-09-18 incident).
              dynamicLabel = `MHINT: ${classification.hintTarget}`;
              const logLine = `${new Date().toISOString()}  ${dynamicLabel}  ${hintSiblings[0]}  "${(prompt ?? '').slice(0, 80).replace(/\n/g, ' ')}"`;
              appendRawLog(logLine);
              // Cost tracking moved to turn_end (review I2 — hardcoded
              // 1000/500 here were fabricated audit data).
              const resolvedGdpval = this.ctx.lookupGdp(hintSiblings[0]) ?? 0;
              // D2: hints name models, not groups; the start group is re-pointed —
              // top models start in 'planning' (old 'strategic'), the mid band in
              // 'code_complex' (old 'tactical'), everything else in 'simple'.
              const hintStartGroup =
                resolvedGdpval >= 700
                  ? 'planning'
                  : resolvedGdpval >= 300
                    ? 'code_complex'
                    : 'simple';
              this.rememberRun(hintStartGroup, hintSiblings[0]);
              await this.driveStream(
                proxy,
                candidates,
                context,
                options,
                dynamicLabel,
                hintStartGroup,
                undefined,
                sourceModel
              );
              return;
            } else {
              // Final v1.6.0 review (Minor): this branch used to log "using
              // as-is" and assign candidates/lastDynamicModel/dynamicLabel
              // for a direct use of the unknown name — but every one of those
              // assignments was dead: the normal-classification block below
              // unconditionally overwrites candidates/lastDynamicModel/
              // dynamicLabel. The ACTUAL behavior (verified in the 2026-09-20
              // "zai-glm-5.3" incident) is fall-through to normal
              // classification, so the log now says what really happens.
              routerLog(
                `[dynamic] HINT model "${shortName}" not found in any group, registry or provider; falling back to normal classification`
              );
            }
          }
        }

        const normalClassification = contentClassification as ClassificationResult;
        let targetGroup: string;
        if (this.ctx.escalation.level !== 'standard') {
          targetGroup = this.ctx.escalation.level;
          routerLog(`[escalation] Using escalated group: ${targetGroup}`);
        } else {
          targetGroup = this.ctx.getGroupForCategory(normalClassification.category, cfg);
        }

        let res = this.ctx.resolve(targetGroup);
        resolvedGroup = targetGroup;
        if (!res) {
          res = this.ctx.resolve('simple');
          resolvedGroup = 'simple';
        }
        if (!res) throw new Error(`No models for dynamic target "${targetGroup}"`);

        const ranked = [
          ...res.candidates,
          ...this.fallbackGroupCandidates(targetGroup, res.candidates),
        ];
        const kept = this.previousModelToKeep(normalClassification, ranked);
        candidates = kept ? [kept, ...ranked.filter((r) => r !== kept)] : ranked;
        // The turn's model: the kept previous model on a continue turn, the
        // group's pick otherwise.
        const selected = kept ?? res.selected;
        if (kept && kept !== res.selected) {
          routerLog(
            `[routing] continue keeps ${kept} (the ranking would have led with ${res.selected})`
          );
        }
        if (!inSubCall()) this.ctx.lastDynamicModel = selected;
        this.rememberRun(resolvedGroup, selected);
        dynamicLabel = `${normalClassification.category} → ${targetGroup}`;
        const logLine = `${new Date().toISOString()}  ${dynamicLabel}  ${selected}  "${(prompt ?? '').slice(0, 80).replace(/\n/g, ' ')}"`;
        appendRawLog(logLine);
        // Cost tracking moved to turn_end (review I2 — hardcoded
        // 1000/500 here were fabricated audit data).
      } catch (err) {
        warnLog('[dynamic] classification failed, using fallback:', err);
        // D4: the three exits of the former 'fallback' group point at 'simple'.
        const fb = this.resolveBaseGroup();
        if (!fb) {
          pushStreamError(
            proxy,
            `[router] Dynamic routing failed: ${err instanceof Error ? err.message : textOf(err)}`,
            '[router] dynamic classification and fallback routing both unavailable',
            sourceModel
          );
          return;
        }
        resolvedGroup = fb.group;
        candidates = [...fb.res.candidates];
      }
      await this.driveStream(
        proxy,
        candidates,
        context,
        options,
        dynamicLabel,
        resolvedGroup,
        undefined,
        sourceModel
      );
    })()
      .catch((err: unknown) => {
        // The try/catch above covers classification, but its own catch branch
        // resolves the fallback group; a throw there must still end the stream.
        this.failStream(proxy, err, 'in dynamic routing', sourceModel);
      })
      .finally(() => this.ctx.selectionBatch.end());
    return proxy;
  }

  // ── driveStream ──────────────────────────────────────────────────────────

  /**
   * Walks the candidates onto `proxy`. Never rejects, and always leaves the
   * proxy terminated: every caller starts it fire-and-forget (groupStream's
   * static path, the dynamic path's async IIFE, the stream proxy), and a
   * rejection there was both unhandled (Node's default mode terminates the
   * process) and a hang, because the proxy never got a terminal event. Only
   * each candidate attempt is guarded inside walkCandidates; this catches
   * everything around it (token estimate, pre-flight checks, narration,
   * error aggregation). Pushing onto an already-terminated proxy is a no-op
   * in pi-ai, so the error event cannot clobber a served answer.
   */
  async driveStream(
    proxy: AssistantMessageEventStream,
    candidates: string[],
    context: Context,
    options: SimpleStreamOptions | undefined,
    label?: string,
    groupName?: string,
    visitedGroups?: Set<string>,
    sourceModel?: SourceModelInfo
  ): Promise<void> {
    // The walk joins the request's batch (openGroupStream) or, on the static
    // and the tool follow-up path, opens it; recordServedRef commits it when
    // a stream opens. A sub-call's walk writes nothing anyway.
    this.ctx.selectionBatch.begin();
    try {
      await this.walkCandidates(
        proxy,
        candidates,
        context,
        options,
        label,
        groupName,
        visitedGroups,
        sourceModel
      );
    } catch (err) {
      this.failStream(
        proxy,
        err,
        `outside the candidate loop for group ${groupName ?? label ?? '?'}`,
        sourceModel
      );
    } finally {
      this.ctx.selectionBatch.end();
    }
  }

  /** Terminates `proxy` with a router error for a throw the routing code did not expect. */
  /**
   * The category of a pinned turn's content (see groupStream). A user pin
   * (HINT model/group) yields a hint with no category, so the content is
   * classified again with the HINT head removed. Automatic hints (compaction
   * continuity) are the router's own choice, not a user pin, and pass through.
   * A failed content classification must not fail a turn whose pin is valid:
   * the memory keeps its previous value and the pin routes as before.
   */
  private async classifyBehindPin(
    classification: FullClassificationResult,
    prompt: string,
    classifyOpts: ClassificationOptions
  ): Promise<FullClassificationResult> {
    if (!('hintType' in classification) || classification.origin === 'auto') return classification;
    const content = stripHintHead(prompt);
    if (!content) return classification;
    try {
      return await this.ctx.classifyPrompt(content, classifyOpts);
    } catch (err) {
      warnLog(
        '[dynamic] pinned turn: content classification failed, keeping previous category',
        err
      );
      return classification;
    }
  }

  private failStream(
    proxy: AssistantMessageEventStream,
    err: unknown,
    where: string,
    sourceModel?: SourceModelInfo
  ): void {
    const detail = err instanceof Error ? err.message : textOf(err);
    errorLog(`[router] routing threw ${where}`, err);
    pushStreamError(
      proxy,
      `[router] Routing failed: ${detail}`,
      `[router] routing failed: ${detail}`,
      sourceModel
    );
  }

  private async walkCandidates(
    proxy: AssistantMessageEventStream,
    candidates: string[],
    context: Context,
    options: SimpleStreamOptions | undefined,
    label?: string,
    groupName?: string,
    visitedGroups?: Set<string>,
    sourceModel?: SourceModelInfo
  ): Promise<void> {
    const ctx = this.ctx;

    // Pre-release review t2 (Critical): with ZERO candidates the loop below
    // runs zero times, allErrors stays empty and the tail's
    // `if (allErrors.length > 0)` never fires — the proxy received no terminal
    // event at all and Pi's drainStream waited forever (a silent hang).
    // Reachable in production when every candidate of a group is on cooldown,
    // blocked or unconfigured at selection time. Terminate explicitly.
    if (candidates.length === 0) {
      const where = groupName
        ? `group "${groupName}"`
        : label
          ? `label "${label}"`
          : 'this request';
      const detail = `no eligible candidates for ${where} — every model is on cooldown, blocked, or unconfigured`;
      errorLog(`[router] routing stopped: ${detail}`);
      pushStreamError(
        proxy,
        `[router] Routing failed: ${detail}`,
        `[router] routing failed: ${detail}`,
        sourceModel
      );
      return;
    }

    const allErrors: { ref: string; message: string }[] = [];
    // A line the router composed: never scanned for overflow wording (the
    // window skip and a quoted repetition loop both say "context window").
    const pushRouterLine = (ref: string, message: string): void => {
      allErrors.push({ ref, message });
    };
    // A failure as the provider reported it, directly or as the walk's
    // 'context_overflow' reason. A thrown stream's wording only reaches the
    // detail, which is scanned but not displayed.
    const pushError = (ref: string, message: string, detail = ''): void => {
      pushRouterLine(ref, message);
      if (
        message.endsWith('context_overflow') ||
        [message, detail].some((t) => isOverflowErrorText(t) || isOverflowDeltaText(t))
      )
        this.compactionUnlocks.add(proxy);
    };
    // What compaction cannot shrink: system prompt and tool schemas.
    const fitsAfterCompaction = (windowTokens: number | null): boolean =>
      planOutputBudget({
        windowTokens,
        inputTokens:
          estimateInputTokens({
            messages: context.messages.filter((message) => message.role === 'system'),
          }) + COMPACTED_HISTORY_TOKENS,
        requestedOutput: undefined,
      }).kind !== 'skip';

    let contextOverflowSkips = 0;
    // I4: whether this turn carries tools decides if printed tool-call markup
    // is a failure (tools present: the model should have called one) or a
    // legitimate answer (no tools: the same text is prose).
    const hasTools = getCurrentTools(context.messages).length > 0;
    // Bounded wait-for-reset: at most ONE wait-and-retry per driveStream call,
    // so a chain of short-reset rate limits can't turn the wait path into a
    // livelock (each wait retries the SAME model once, then falls through to
    // the normal cascade).
    let rateLimitWaitUsed = false;
    const contextTokens = ctx.estimateContextTokens(context);
    // Planning input = message text + system prompt + tool schemas (the
    // provider counts all three against the window).
    const planningTokens = estimateInputTokens(context);

    // Narration lookahead (live finding 2026-10-03): the ", trying X …"
    // suffix previously picked the first candidate not in a cooldown — but
    // the loop's pre-flight guards also skip wedged providers, ollama when
    // the daemon is down, and candidates whose context window is too small
    // for the current turn. The suffix named refs the cascade then silently
    // skipped ("trying ollama/mistral-nemo:latest" while it actually
    // streamed mistral/zai-glm-5-3). Apply the same predicates here so the
    // narration names a ref the loop will REALLY attempt next.
    // Known limitation: tryStream-level skips (e.g. "no API key") are only
    // discoverable by attempting the stream — the suffix can still name such
    // a ref; the skip then lands in the cascade's error aggregation.
    const nextAttemptableRef = (from: number): string | undefined => {
      for (let j = from; j < candidates.length; j++) {
        const r = candidates[j];
        if (ctx.isLimited(r)) continue;
        if (ctx.isBreakerOpen(r)) continue;
        if (r.startsWith('ollama/') && isOllamaProbablyDown()) continue;
        const w = ctx.getModelContextWindow(r);
        if (
          planOutputBudget({
            windowTokens: w,
            inputTokens: planningTokens,
            requestedOutput: undefined,
          }).kind === 'skip'
        )
          continue;
        return r;
      }
      return undefined;
    };

    for (let i = 0; i < candidates.length; i++) {
      const ref = candidates[i];
      if (ctx.isLimited(ref)) {
        pushRouterLine(ref, `skipped, still in cooldown (${ctx.router.limitSecs(ref)}s remaining)`);
        continue;
      }
      // Pre-flight breaker skip (plan Phase 2, generalized from the
      // local-only watchdog skip): the provider's breaker is open — the
      // candidate would burn its own hop (and, for stalls, its own
      // timeout) on a provider the evidence already condemned. Because the
      // check re-runs on every loop iteration, the trip rule fires
      // MID-WALK and the remaining candidates of the just-tripped provider
      // are skipped within the SAME walk (plan D3).
      if (ctx.isBreakerOpen(ref)) {
        const st = breakerState(
          ctx.cache,
          ref.split('/')[0],
          Date.now(),
          resolveBreakerTuning(ctx.cfg.provider_breaker)
        );
        const secsLeft = st.until ? Math.max(0, Math.ceil((st.until - Date.now()) / 1000)) : 0;
        pushRouterLine(ref, `skipped, provider breaker open (${secsLeft}s remaining)`);
        ctx.noteBreakerSkip(ref);
        continue;
      }
      // Local availability guard (live finding 2026-10-03): when the Ollama
      // daemon is down (shut down intentionally or crashed), don't burn a
      // doomed live "Connection error" attempt per ollama/* candidate in the
      // fallback chain — the availability probe already knows. Negative
      // probe results are TTL-cached in ollama-utils, so a down daemon costs
      // at most one real probe per TTL window, not one per candidate.
      if (ref.startsWith('ollama/') && !(await isOllamaAvailable())) {
        pushRouterLine(ref, 'skipped, ollama daemon unavailable (availability probe)');
        continue;
      }
      const ctxWindow = ctx.getModelContextWindow(ref);
      const preflight = planOutputBudget({
        windowTokens: ctxWindow,
        inputTokens: planningTokens,
        requestedOutput: undefined,
      });
      if (preflight.kind === 'skip') {
        pushRouterLine(
          ref,
          `skipped, context window ${ctxWindow} < ${preflight.neededTokens} tokens needed`
        );
        contextOverflowSkips++;
        if (fitsAfterCompaction(ctxWindow)) this.compactionUnlocks.add(proxy);
        continue;
      }
      const attempt = openCandidateAttempt(options);
      // S1 (final v1.6.0 review): set by the catch below when the failure has
      // ALREADY been recorded. The `!target` block used to record a second,
      // identical provider_error for the same thrown open — two ring-buffer
      // entries + two soft-failure hits per real failure, breaking the
      // "⚠N err == N events" footer contract and doubling the backoff
      // cadence. `!target` must only record the SILENT-skip path (tryStream
      // returned null with a skipReason and never threw).
      let openFailureText: string | undefined;
      const target = await ctx.tryStream(ref, context, attempt.options).catch((err: unknown) => {
        // An Error's own message when present, else an honest stringify
        // (textOf JSON-serializes objects instead of '[object Object]').
        const errorMsg = err instanceof Error && err.message ? err.message : textOf(err);
        const isExpectedError = isExpectedTransientError(errorMsg);
        if (!isExpectedError) warnLog(`[router] Skipping ${ref}: ${errorMsg}`);
        pushError(ref, errorMsg);
        // Routed through recordStreamFailure (review round 2, Finding 1):
        // every main-loop failure must reach the session_errors ring buffer,
        // not just the rate-limit sites. The seam evaluates
        // isPaidCloudRateLimitFailure on the error text — a 429-shaped open
        // failure now correctly takes the hard path instead of a soft hop.
        openFailureText = errorMsg;
        ctx.recordStreamFailure(ref, 'provider_error', undefined, errorMsg);
        // A thrown OPEN is a request-level provider failure (e.g. a cloud
        // provider's "Connection error" — the 172-line Ollama gap in the
        // plan's evidence table): provider-level evidence, plan D1.
        if (ctx.observeProviderFailure(ref, 'provider_error', errorMsg))
          narrateBreakerOpen(ctx, proxy, ref);
        pushRouterInfoLogged(
          proxy,
          // Same bar as the consume-catch narration: provider text can
          // quote request headers or auth material (a 429 body echoing an
          // API key), and the transcript is user-visible — sanitize.
          `> [router] Trying next model (${ref} unavailable: ${sanitizeForLog(errorMsg)})\n\n`
        );
        return null;
      });
      if (!target) {
        attempt.abandon();
        if (openFailureText === undefined) {
          // Silent-skip path: tryStream returned null without throwing
          // (no API key, local concurrency limit, ...) — skipReason carries
          // the cause; record THIS failure exactly once. A skip without a
          // reason (a concurrent walk on the same ref clears the shared map
          // in tryStream) still counts as a failure: a walk of only such
          // skips otherwise ends with no terminal event (review of PR #238).
          const why = ctx.skipReasons.get(ref);
          pushRouterLine(ref, why ?? 'skipped by tryStream (no reason recorded)');
          // tryStream has its own window guard (stream-proxy.ts) and its own
          // window lookup, so it can skip what the pre-flight let through.
          const skippedWindow = /^context window (\d+) </.exec(why ?? '')?.[1];
          if (skippedWindow && fitsAfterCompaction(Number(skippedWindow)))
            this.compactionUnlocks.add(proxy);
          ctx.recordStreamFailure(ref, 'provider_error', undefined, why ? String(why) : undefined);
        }
        continue;
      }

      const prefix = label ? `${label} · ${ref}` : ref;
      pushRouterInfoLogged(proxy, `> [router] ${prefix}\n\n`);
      recordServedRef(ctx, ref, groupName);

      let attemptSucceeded = false;
      // M3: the stream's own duration — the only honest latency sample for
      // this model (the turn also contains tools and sub-calls).
      const streamT0 = Date.now();
      try {
        const result = await ctx.consumeWithDetection(
          target.stream,
          proxy,
          ctx.getEmptyResponseTimeout(ref),
          ctx.getStallTimeout(ref),
          String(ref),
          hasTools
        );

        if (result.ok) {
          attemptSucceeded = true;
          ctx.recordOk(ref);
          return;
        }
        if (result.reason === 'aborted') return;
        if (result.reason === 'provider_error' && result.detail)
          ctx.observeFailure(ref, result.detail);

        if (result.reason === 'rate_limit_exceeded') {
          const freeDayCap = isFreeTierDailyCapText(String(result.detail ?? ''));
          // Keep the provider's own words in the log: a daily account cap and a
          // shared upstream pool need different handling and look alike otherwise.
          routerLog(
            `[router] ${ref} 429 body: ${formatRateLimitBodyForLog(String(result.detail ?? ''))}`
          );
          ctx.recordStreamFailure(
            ref,
            String(result.reason),
            freeDayCap ? undefined : result.resetAtMs,
            result.detail
          );
          pushError(ref, 'rate_limit_exceeded');

          // OpenRouter's free-models-per-day cap is ACCOUNT-WIDE and resets
          // at 00:00 UTC (live finding 2026-10-03). Per-model escalating
          // backoffs (60s → 2m → …) re-burned a doomed attempt per :free
          // candidate on EVERY later turn — 14 of one session's 23 recorded
          // errors, 1475 router.log lines in a single day. Cool down ALL
          // :free refs until the next UTC midnight instead, and narrate the
          // cap as what it is. The reset time shown is the router's OWN
          // cooldown end ("backing off …, until HH:MM"), not a provider-announced
          // reset — the 429 body names no time; midnight UTC is our
          // inference from OpenRouter's documented daily-cap policy.
          if (freeDayCap) {
            const untilMs = nextUtcMidnightMs();
            const limitedCount = ctx.limitFreeDayCap?.(candidates, untilMs) ?? 0;
            routerLog(
              `[router] ${ref} — OpenRouter free-tier daily cap (account-wide): ` +
                `${limitedCount} :free model(s) limited until ${new Date(untilMs).toISOString()}`
            );
            const capResetMsg = ctx.formatResetMsg(ref, undefined);
            const capNextRef = nextAttemptableRef(i + 1);
            const capSuffix = capNextRef ? `, trying ${capNextRef} …` : '';
            pushRouterInfoLogged(
              proxy,
              `> [router] ${ref} — free-tier daily request cap reached (all :free models)${capResetMsg}${capSuffix}\n\n`
            );
            continue;
          }

          const resetMsg = ctx.formatResetMsg(ref, result.resetAtMs);

          // Bounded wait-for-reset: when the provider TOLD us when the limit
          // clears and that moment is near, waiting beats burning the whole
          // chain. Without this, a short window (Mistral TPM "Try again in
          // 60s", 2026-09-27 incident) makes the cascade record failures on
          // every other candidate; the next request repeats the burn, and
          // within minutes all candidates sit on escalated cooldowns while
          // the originally limited model has long been available again.
          const waitMaxMs = ctx.getRateLimitWaitMaxMs();
          const resetInMs =
            result.resetAtMs && Number.isFinite(result.resetAtMs)
              ? result.resetAtMs - Date.now()
              : -1;
          if (waitMaxMs > 0 && !rateLimitWaitUsed && resetInMs > 0 && resetInMs <= waitMaxMs) {
            rateLimitWaitUsed = true;
            const waitSecs = Math.ceil(resetInMs / 1000);
            routerLog(
              `[router] ${ref} rate-limited with known near reset — waiting ${waitSecs}s, then retrying the same model (rate_limit_wait_max_ms=${waitMaxMs})`
            );
            pushRouterInfoLogged(
              proxy,
              `> [router] ${ref} — rate limited${resetMsg} — waiting ${waitSecs}s, then retrying…\n\n`
            );
            await sleepMs(resetInMs + 2000);
            const retryAttempt = openCandidateAttempt(options);
            const retryTarget = await ctx
              .tryStream(ref, context, retryAttempt.options)
              .catch(() => null);
            if (!retryTarget) retryAttempt.abandon();
            if (retryTarget) {
              let retrySucceeded = false;
              // M3: a retried stream is time the user waited for — book it too
              // (open decision 2).
              const retryT0 = Date.now();
              try {
                const retryResult = await ctx.consumeWithDetection(
                  retryTarget.stream,
                  proxy,
                  ctx.getEmptyResponseTimeout(ref),
                  ctx.getStallTimeout(ref),
                  String(ref),
                  hasTools
                );
                if (retryResult.ok) {
                  retrySucceeded = true;
                  ctx.recordOk(ref);
                  return;
                }
                if (retryResult.reason === 'aborted') return;
                // Feed the blocklist observer like the main loop does, so a
                // provider_error seen during the post-wait retry (e.g. a bare
                // 422) still counts toward the learned-blocklist streaks.
                if (retryResult.reason === 'provider_error' && retryResult.detail)
                  ctx.observeFailure(ref, retryResult.detail);
                // Still failing after the reset window — record it, tell the
                // user, and fall through to the normal cascade.
                ctx.recordStreamFailure(
                  ref,
                  String(retryResult.reason),
                  retryResult.resetAtMs,
                  retryResult.detail
                );
                pushError(
                  ref,
                  `still failing after wait: ${retryResult.reason}`,
                  retryResult.detail
                );
                pushRouterInfoLogged(
                  proxy,
                  `> [router] ${ref} — still failing after waiting (${retryResult.reason}), trying next…\n\n`
                );
              } finally {
                ctx.addTurnStreamMs(Date.now() - retryT0);
                if (!retrySucceeded) retryAttempt.abandon();
                ctx.releaseLocalSlot(ref);
              }
            }
            continue;
          }

          const nextRef = nextAttemptableRef(i + 1);
          const suffix = nextRef ? `, trying ${nextRef} …` : '';
          pushRouterInfoLogged(
            proxy,
            `> [router] ${ref} — rate limit/spend limit reached${resetMsg}${suffix}\n\n`
          );
          continue;
        }
        if (result.reason === 'context_overflow') {
          const errInfo = extractContextWindowFromError(result.detail);

          // Update the registry with the real context window so future requests
          // don't try this model for the current (or similar) context size.
          if (errInfo) {
            ctx.updateModelContextWindow(ref, errInfo.actualContextWindow);
            routerLog(
              `[router] ${ref} context window is ${errInfo.actualContextWindow.toLocaleString('en-US')} tokens (discovered from overflow error; prompt was ${errInfo.requestedTokens.toLocaleString('en-US')} tokens)`
            );
          }

          // Filter remaining candidates to those with enough context window.
          // If the error gave us the real numbers, use them (much more accurate
          // than our token estimate). Otherwise fall back to the estimate.
          const minNeeded = errInfo?.requestedTokens ?? contextTokens;
          const largerCandidates = candidates.slice(i + 1).filter((r) => {
            const cw = ctx.getModelContextWindow(r);
            return !cw || cw > minNeeded;
          });

          // Try larger-context models first before giving up.
          if (largerCandidates.length > 0) {
            // They may fail for other reasons; the dead end still has to know.
            this.compactionUnlocks.add(proxy);
            // Record the overflow as a soft failure so cooldown excludes this
            // model from the retry pass — guarding against unbounded recursion
            // when the error text is unparseable (errInfo === null) and the
            // registry update didn't happen (via the recordStreamFailure
            // seam, which also feeds the session_errors buffer — review
            // round 2, Finding 1).
            ctx.recordStreamFailure(ref, 'context_overflow', undefined, result.detail);
            // Don't re-include the overflowing model: it's already known too
            // small (parseable) or on cooldown (unparseable). Slicing past i
            // + the larger candidates avoids retrying the same overflow.
            const tried = [...largerCandidates];
            const label2 = label
              ? `${label} (context overflow → trying larger)`
              : `${groupName ?? ref} (context overflow → trying larger)`;
            pushRouterInfoLogged(
              proxy,
              `> [router] ${ref} context window (${errInfo?.actualContextWindow.toLocaleString('en-US') ?? '?'} tokens) < ${minNeeded.toLocaleString('en-US')} needed — trying ${largerCandidates.length} larger model(s)…\n\n`
            );
            await this.driveStream(
              proxy,
              tried,
              context,
              options,
              label2,
              groupName,
              undefined,
              sourceModel
            );
            return;
          }

          // No larger candidates remain — this is a genuine overflow.
          // (No pushError here: the walk returns right after the terminal
          // pushStreamError below, so an allErrors entry on this path is never
          // consumed by the end-of-walk aggregation — dead store, removed per
          // AGENTS.md §7, mutation slice-2 triage mutant 741.)
          ctx.recordStreamFailure(ref, 'context_overflow', undefined, result.detail);
          pushStreamError(
            proxy,
            `[router] ${ref} rejected the prompt as too large for its context window — triggering compaction.`,
            quotable(result.detail)
              ? `prompt is too long: ${result.detail}`
              : `prompt is too long: ${contextTokens} tokens exceeds the maximum context length of available models`,
            sourceModel
          );
          return;
        }
        if (result.reason === 'repetition_loop') {
          pushRouterLine(ref, `repetition_loop (${result.detail ?? 'stuck repeating output'})`);
          ctx.recordStreamFailure(ref, 'repetition_loop', undefined, result.detail);
          const nextRef = nextAttemptableRef(i + 1);
          const suffix = nextRef ? `, trying ${nextRef} …` : '';
          pushRouterInfoLogged(
            proxy,
            `> [router] ${ref} — stuck in a repetition loop (${result.detail ?? 'loop detected'})${suffix}\n\n`
          );
          continue;
        }
        if (result.reason === 'truncated_length') {
          pushError(ref, 'truncated_length (hit max output tokens — answer incomplete)');
          ctx.recordStreamFailure(ref, 'truncated_length');
          const nextRef = nextAttemptableRef(i + 1);
          const suffix = nextRef ? `, trying ${nextRef} …` : '';
          pushRouterInfoLogged(
            proxy,
            `> [router] ${ref} — output truncated at max tokens (task incomplete)${suffix}\n\n`
          );
          continue;
        }
        // Pass the error detail: since provider_error became text-gated
        // (2026-09-27), the guard without it could never see a 429/402 and
        // would wrongly route genuine rate-limit provider errors into the
        // soft branch while recordStreamFailure (which does get the detail)
        // would have escalated them — the two sites must stay in sync.
        if (isPaidCloudRateLimitFailure(ref, String(result.reason), result.detail)) {
          ctx.recordStreamFailure(ref, String(result.reason), result.resetAtMs, result.detail);
          pushError(ref, `${result.reason} (treated as rate-limit)`);
          // Empty responses and timeouts on PAID cloud models take this
          // per-model "likely rate limit" path — but they are still
          // provider-level evidence (plan D1; the biggest class in the log
          // evidence: the bridge wedge cascades). A provider_error that
          // REACHED this branch is 429/402/rate-limit-shaped text and never
          // counts as evidence.
          if (
            result.reason !== 'provider_error' &&
            ctx.observeProviderFailure(ref, String(result.reason), result.detail)
          ) {
            narrateBreakerOpen(ctx, proxy, ref);
          }
          const nextRef = nextAttemptableRef(i + 1);
          const suffix = nextRef ? `, trying ${nextRef} …` : '';
          const paidLabel =
            result.reason === 'stall_timeout'
              ? 'stream stalled (likely rate limit)'
              : result.reason === 'provider_error'
                ? `provider error${result.detail ? `: ${result.detail}` : ''} (likely rate limit)`
                : emptyResponseLabel(ref);
          const resetMsg = ctx.formatResetMsg(ref, result.resetAtMs);
          pushRouterInfoLogged(proxy, `> [router] ${ref} — ${paidLabel}${resetMsg}${suffix}\n\n`);
          continue;
        }
        // Soft failure — through the seam so it reaches the ring buffer
        // too (review round 2, Finding 1). isPaidCloudRateLimitFailure was
        // evaluated FALSE just above with the SAME reason+detail, so this is
        // deterministically soft here.
        pushError(ref, String(result.reason), result.detail);
        ctx.recordStreamFailure(ref, String(result.reason), result.resetAtMs, result.detail);
        // Every soft failure of a D1 evidence kind feeds the provider
        // breaker (plan Phase 2 — not only local timeouts anymore); the
        // seam filters non-evidence reasons/texts, and returns true only
        // when this failure newly OPENS the breaker (narrate once, D6).
        if (ctx.observeProviderFailure(ref, String(result.reason), result.detail)) {
          narrateBreakerOpen(ctx, proxy, ref);
        }
        const reason =
          result.reason === 'empty_timeout'
            ? 'no response within timeout'
            : result.reason === 'stall_timeout'
              ? 'stream stalled mid-response'
              : result.reason === 'provider_error'
                ? `provider error${result.detail ? `: ${result.detail}` : ''}`
                : result.reason === 'stream_threw'
                  ? `stream error${result.detail ? `: ${result.detail}` : ''}`
                  : result.reason === 'tool_markup_as_text'
                    ? 'printed tool-call markup as text instead of calling a tool'
                    : 'empty response from model';
        const nextRef = nextAttemptableRef(i + 1);
        const suffix = nextRef ? `, trying ${nextRef} …` : '';
        pushRouterInfoLogged(proxy, `> [router] ${ref} — ${reason}${suffix}\n\n`);
      } catch (streamError) {
        const errorMsg = streamError instanceof Error ? streamError.message : String(streamError);
        pushError(ref, errorMsg);
        ctx.observeFailure(ref, errorMsg);
        // Seam (review round 2, Finding 1): stream exceptions must land in
        // the session_errors buffer as well — this catch is where the
        // 2026-09-27 422/timeout waves would have been invisible.
        ctx.recordStreamFailure(ref, 'provider_error', undefined, errorMsg);
        if (ctx.observeProviderFailure(ref, 'provider_error', errorMsg))
          narrateBreakerOpen(ctx, proxy, ref);
        const nextRef = nextAttemptableRef(i + 1);
        const suffix = nextRef ? `, trying ${nextRef} …` : '';
        pushRouterInfoLogged(
          proxy,
          `> [router] ${ref} — error: ${sanitizeForLog(errorMsg)}${suffix}\n\n`
        );
      } finally {
        // Cancel the provider-side work of every attempt that did not win
        // (see openCandidateAttempt) — including timeouts, where the
        // upstream is otherwise still running.
        ctx.addTurnStreamMs(Date.now() - streamT0);
        if (!attemptSucceeded) attempt.abandon();
        // Release the local concurrency slot acquired in tryStream. Must
        // run on every path: success (return), soft-failure (continue),
        // and hard-failure (catch). Cloud providers were never counted and
        // are never released — guarded by isLocalProvider(ref).
        ctx.releaseLocalSlot(ref);
      }
    }

    // Fallback cascade
    const allFailed = allErrors.length > 0;
    if (allFailed && groupName) {
      const visited = visitedGroups ?? new Set<string>();
      visited.add(groupName);
      const fallbackGroup = getFallbackGroup(groupName, ctx.cfg.model_groups, visited);
      if (fallbackGroup) {
        const fb = ctx.resolve(fallbackGroup);
        if (fb?.candidates?.length) {
          pushRouterInfoLogged(
            proxy,
            `> [router] All models in ${groupName} failed, trying ${fallbackGroup}...\n\n`
          );
          await this.driveStream(
            proxy,
            fb.candidates,
            context,
            options,
            `${label ?? groupName}→${fallbackGroup}`,
            fallbackGroup,
            visited,
            sourceModel
          );
          return;
        }
      }
    }

    // Context-overflow short-circuit
    if (allFailed && contextOverflowSkips > 0 && contextOverflowSkips === allErrors.length) {
      pushStreamError(
        proxy,
        `[router] Conversation (${contextTokens} tokens) exceeds every available model's context window — triggering compaction.`,
        `prompt is too long: ${contextTokens} tokens exceeds the maximum context length of available models`,
        sourceModel
      );
      return;
    }

    // Never dead-end behind open breakers (plan D4). The gap this closes:
    // a breaker skip is not `isLimited`, so the total-cooldown collapse
    // below never saw it — when EVERY remaining attemptable candidate sits
    // behind an open breaker, the walk used to hard-fail with "all
    // candidates failed". Instead, pick the candidate of the breaker with
    // the SOONEST expiry and treat it as a forced half-open probe (the
    // same idea as the cooldown collapse, but breaker-aware). A breaker can
    // only ever reorder and delay attempts, never remove the last option.
    const allBehindBreaker =
      allFailed && candidates.length > 0 && candidates.every((r) => ctx.isBreakerOpen(r));
    if (allBehindBreaker) {
      let probeRef: string | null = null;
      let soonestUntil = Number.POSITIVE_INFINITY;
      for (const r of candidates) {
        const st = breakerState(
          ctx.cache,
          r.split('/')[0],
          Date.now(),
          resolveBreakerTuning(ctx.cfg.provider_breaker)
        );
        // Ties keep the earlier (higher-ranked) candidate — the same one
        // the regular half-open would probe (plan D5).
        if (st.open && st.until !== undefined && st.until < soonestUntil) {
          soonestUntil = st.until;
          probeRef = r;
        }
      }
      if (probeRef) {
        const probeProvider = probeRef.split('/')[0];
        routerLog(
          `[router] Breaker dead-end — every remaining candidate sits behind an open breaker. Forced half-open probe of ${probeRef} (breaker expires in ${Math.ceil((soonestUntil - Date.now()) / 1000)}s).`
        );
        pushRouterInfoLogged(
          proxy,
          `> [router] All remaining candidates sit behind open provider breakers — probing wedged provider ${probeProvider} via ${probeRef}…\n\n`
        );
        // Mirror the cooldown collapse's self-poisoning guard: if the probe
        // ref also sits in a rate-limit cooldown with a NEAR reset, wait for
        // it instead of force-retrying into a known-unexpired cooldown.
        const probeSecs = ctx.router.limitSecs(probeRef);
        const waitMaxMs = ctx.getRateLimitWaitMaxMs();
        if (ctx.isLimited(probeRef) && waitMaxMs > 0 && probeSecs * 1000 <= waitMaxMs) {
          pushRouterInfoLogged(
            proxy,
            `> [router] Waiting ${probeSecs}s for ${probeRef}'s cooldown, then probing…\n\n`
          );
          await sleepMs(probeSecs * 1000 + 2000);
        }
        recordServedRef(ctx, probeRef, groupName);
        const probeAttempt = openCandidateAttempt(options);
        const probeTarget = await ctx
          .tryStream(probeRef, context, probeAttempt.options)
          .catch((err) => {
            const errorMsg = err instanceof Error ? err.message : textOf(err);
            pushError(probeRef, `probing wedged provider (forced half-open probe): ${errorMsg}`);
            ctx.recordStreamFailure(probeRef, 'provider_error', undefined, errorMsg);
            ctx.observeProviderFailure(probeRef, 'provider_error', errorMsg);
            return null;
          });
        if (!probeTarget) probeAttempt.abandon();
        if (probeTarget) {
          let probeSucceeded = false;
          const probeT0 = Date.now(); // M3
          try {
            const result = await ctx.consumeWithDetection(
              probeTarget.stream,
              proxy,
              ctx.getEmptyResponseTimeout(probeRef),
              ctx.getStallTimeout(probeRef),
              probeRef,
              hasTools
            );
            if (result.ok) {
              probeSucceeded = true;
              ctx.recordOk(probeRef);
              return;
            }
            if (result.reason === 'aborted') return;
            if (result.reason === 'provider_error' && result.detail)
              ctx.observeFailure(probeRef, result.detail);
            // The forced probe failed: label it as the probe attempt in the
            // error aggregation (plan D4) — never as a plain cascade failure.
            pushError(
              probeRef,
              `probing wedged provider (forced half-open probe): ${result.reason}`,
              result.detail
            );
            ctx.recordStreamFailure(
              probeRef,
              String(result.reason),
              result.resetAtMs,
              result.detail
            );
            ctx.observeProviderFailure(probeRef, String(result.reason), result.detail);
          } catch (streamError) {
            const errorMsg =
              streamError instanceof Error ? streamError.message : String(streamError);
            pushError(probeRef, `probing wedged provider (forced half-open probe): ${errorMsg}`);
            ctx.observeFailure(probeRef, errorMsg);
            ctx.recordStreamFailure(probeRef, 'provider_error', undefined, errorMsg);
            ctx.observeProviderFailure(probeRef, 'provider_error', errorMsg);
          } finally {
            ctx.addTurnStreamMs(Date.now() - probeT0);
            if (!probeSucceeded) probeAttempt.abandon();
            ctx.releaseLocalSlot(probeRef);
          }
        }
        // A successful probe returned above; a failed one falls through to
        // the aggregate error below (which ends the proxy stream) — the walk
        // really tried its last option before failing.
      }
    }

    // Total cooldown collapse.
    // The original strict-equality check (`cooldownSkips === allErrors.length`;
    // the counter itself was dead state and has been removed)
    // misses an important case: when N-1 candidates are pre-skipped as in
    // cooldown and the Nth is tried LIVE, hits a fresh 429, and records its
    // OWN cooldown via recordStreamFailure, then cooldownSkips = N-1 but
    // allErrors.length = N, so the strict equality fails and the router
    // hard-fails instead of retrying the shortest-cooldown candidate.
    // Fix: check whether EVERY candidate is CURRENTLY in cooldown (via
    // isLimited), which captures both the pre-skipped ones AND any candidate
    // whose live failure just put it into cooldown. This is strictly more
    // robust than the counter equality.
    //
    // Deliberate invariant: a ref skipped purely via the context-window guard
    // ("context window too small" short-circuit, ~line 481) does NOT call
    // recordSoftFailure, so ctx.isLimited() stays false for it and it opts
    // out of this collapse condition. That's correct — a context-overflow
    // skip is not a rate-limit cooldown, and a mixed batch (one ctx-too-small
    // + the rest rate-limited) should NOT trigger the cooldown safety net
    // (the ctx-too-small ref has nothing to retry). Kept this way on purpose;
    // a future refactor of the skip logic must preserve this distinction.
    const allInCooldownNow =
      allFailed && !allBehindBreaker && candidates.every((r) => ctx.isLimited(r));
    if (allInCooldownNow && candidates.length > 0) {
      let bestRef: string | null = null;
      let bestSecs = Number.POSITIVE_INFINITY;
      for (const ref of candidates) {
        const secs = ctx.router.limitSecs(ref);
        if (secs < bestSecs) {
          bestSecs = secs;
          bestRef = ref;
        }
      }
      if (bestRef) {
        // Wait for the shortest cooldown instead of force-retrying into a
        // KNOWN-unexpired cooldown. The old immediate force-retry was
        // self-poisoning: it re-tried a model whose own cooldown said "wait
        // Ns", the guaranteed failure recorded ANOTHER hit, and the
        // escalating backoff pushed cooldowns far past the provider's real
        // recovery — the 2026-09-27 incident where the router stayed dead for
        // minutes while the API had long been fine (hard-selecting the model
        // worked, proving the state machine had diverged from reality).
        // Bounded by getRateLimitWaitMaxMs; long remaining times keep the old
        // immediate force-retry semantics.
        const waitMaxMs = ctx.getRateLimitWaitMaxMs();
        if (waitMaxMs > 0 && bestSecs * 1000 <= waitMaxMs) {
          routerLog(
            `[router] Total cooldown collapse — all ${candidates.length} candidate(s) in cooldown. Waiting ${bestSecs}s for ${bestRef} (shortest cooldown), then retrying.`
          );
          pushRouterInfoLogged(
            proxy,
            `> [router] All models in cooldown — waiting ${bestSecs}s for ${bestRef} (shortest cooldown), then retrying…\n\n`
          );
          await sleepMs(bestSecs * 1000 + 2000);
        } else {
          routerLog(
            `[router] Total cooldown collapse — all ${candidates.length} candidate(s) in cooldown. Force-retrying ${bestRef} (${bestSecs}s remaining).`
          );
          pushRouterInfoLogged(
            proxy,
            `> [router] All models in cooldown, retrying ${bestRef} (shortest cooldown, ${bestSecs}s)...\n\n`
          );
        }
        recordServedRef(ctx, bestRef, groupName);
        const collapseAttempt = openCandidateAttempt(options);
        const target = await ctx
          .tryStream(bestRef, context, collapseAttempt.options)
          .catch((err) => {
            const errorMsg = err instanceof Error ? err.message : textOf(err);
            pushError(bestRef, errorMsg);
            ctx.recordStreamFailure(bestRef, 'provider_error', undefined, errorMsg);
            return null;
          });
        if (!target) collapseAttempt.abandon();
        if (target) {
          let collapseSucceeded = false;
          const collapseT0 = Date.now(); // M3
          try {
            const result = await ctx.consumeWithDetection(
              target.stream,
              proxy,
              ctx.getEmptyResponseTimeout(bestRef),
              ctx.getStallTimeout(bestRef),
              bestRef,
              hasTools
            );
            if (result.ok) {
              collapseSucceeded = true;
              ctx.recordOk(bestRef);
              return;
            }
            if (result.reason === 'aborted') return;
            if (result.reason === 'provider_error' && result.detail)
              ctx.observeFailure(bestRef, result.detail);
            pushError(bestRef, String(result.reason), result.detail);
            if (result.reason === 'context_overflow') {
              ctx.recordStreamFailure(bestRef, 'context_overflow', undefined, result.detail);
              pushStreamError(
                proxy,
                `[router] ${bestRef} rejected the prompt as too large for its context window — triggering compaction.`,
                quotable(result.detail)
                  ? `prompt is too long: ${result.detail}`
                  : `prompt is too long: ${contextTokens} tokens exceeds the maximum context length`,
                sourceModel
              );
              return;
            }
            if (result.reason === 'repetition_loop' || result.reason === 'truncated_length') {
              ctx.recordStreamFailure(bestRef, String(result.reason), undefined, result.detail);
              pushRouterInfoLogged(
                proxy,
                `> [router] ${bestRef} — ${result.reason === 'repetition_loop' ? 'stuck in a repetition loop' : 'output truncated at max tokens (task incomplete)'}\n\n`
              );
            } else {
              const frResult = ctx.recordStreamFailure(
                bestRef,
                String(result.reason),
                result.resetAtMs,
                result.detail
              );
              if (frResult.hardLimited) {
                const reasonTxt = String(result.reason);
                const labelTxt =
                  reasonTxt === 'rate_limit_exceeded'
                    ? 'rate limit/spend limit reached'
                    : reasonTxt === 'stall_timeout'
                      ? 'stream stalled (likely rate limit)'
                      : reasonTxt === 'provider_error'
                        ? `provider error${result.detail ? `: ${result.detail}` : ''} (likely rate limit)`
                        : emptyResponseLabel(bestRef);
                const resetMsg = ctx.formatResetMsg(bestRef, result.resetAtMs);
                pushRouterInfoLogged(proxy, `> [router] ${bestRef} — ${labelTxt}${resetMsg}\n\n`);
              }
            }
          } catch (streamError) {
            const errorMsg =
              streamError instanceof Error ? streamError.message : String(streamError);
            pushError(bestRef, errorMsg);
            ctx.observeFailure(bestRef, errorMsg);
            ctx.recordStreamFailure(bestRef, 'provider_error', undefined, errorMsg);
          } finally {
            ctx.addTurnStreamMs(Date.now() - collapseT0);
            if (!collapseSucceeded) collapseAttempt.abandon();
            // Release the local concurrency slot acquired in tryStream for
            // the force-retry candidate. Same guard as the main loop's finally.
            ctx.releaseLocalSlot(bestRef);
          }
        }
      }
    }

    // All candidates exhausted
    if (allErrors.length > 0) {
      const failureLines = allErrors.map(({ ref, message }) => `  • ${ref}: ${message}`).join('\n');
      // Pi decides on auto-compaction from errorMessage alone, so the hint and
      // the `prompt is too long` prefix come from one verdict.
      const compactionHelps = this.compactionUnlocks.has(proxy);
      const overflowLine = compactionHelps
        ? '\n(Detected overflow in stream — Pi should compact and retry.)'
        : '';
      const errorMsg = `[router] All ${allErrors.length} candidate(s) failed:\n${failureLines}${overflowLine}`;
      errorLog(
        `[router] All ${allErrors.length} candidate(s) failed for group ${groupName ?? label ?? '?'}`
      );
      const verdict = `[router] All ${allErrors.length} candidate(s) failed.`;
      pushStreamError(
        proxy,
        errorMsg,
        compactionHelps
          ? `prompt is too long: ${contextTokens} tokens exceeds the maximum context length of available models. ${verdict}`
          : verdict,
        sourceModel
      );
    }
  }

  // ── Private helpers (exclusively used by groupStream/driveStream) ──────

  private extractPreviousUserMessage(context: Context): string | undefined {
    // Stripped of router narration (see stripRouterNarration in ./utils.ts) as
    // defense in depth: this feeds the classifier's "Context" block, which the
    // prompt already instructs the classifier to never read a HINT from, but a
    // weak/local classifier model can still misread "HINT: <model>" wherever
    // it appears in the combined prompt text.
    // Memory-extension blocks are not user turns (see isMemoryContextText):
    // they sit right before every real prompt and used to BE the "previous"
    // message for most of the live traffic.
    try {
      const userMsgs = context.messages.filter((m) => m.role === 'user');
      // The last user message is the current prompt (by position); the
      // previous one is the last REAL user turn before it.
      const earlier = realUserMessages(userMsgs.slice(0, -1));
      const prev = earlier[earlier.length - 1];
      if (!prev) return undefined;
      return stripRouterNarration(messageText(prev.content)).slice(0, 150);
    } catch {
      /* context shape unknown */
    }
    return undefined;
  }
}
