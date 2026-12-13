/**
 * Core pi event handlers, extracted from index.ts (refactor plan
 * 2026-10-02, task 9): session_start (load, scan kick-off, group model
 * registration), model_select, turn_start, turn_end (cost/footer updates,
 * every-10-turns saveCache), tool_call (expensive-model read block),
 * tool_result (rate-limit detection), and the session_shutdown that saves
 * the cache. Registration happens at factory time, preserving the handlers'
 * relative order; the LAST session_shutdown (session anchor reset) and the
 * process-exit/signal cleanup deliberately stay at the bottom of index.ts.
 * Pure code motion.
 */

import { resolveReadBlockStreamRef, checkReadBlock } from './bulk-read.ts';
import { costTracker } from './cost-tracker.ts';
import { handleReadDelegation } from './delegation.ts';
import { runAsSubCall } from './subcall-scope.ts';
import { setProjectLogDir, debugLog, routerLog, warnLog } from './logger.ts';
import {
  disposeRouterRequiredChildExtension,
  registerRouterAsRequiredChildExtension,
  routerExtensionEntryPath,
} from './required-child-extensions.ts';
import { branchThinkingLevel, groupSelectionToMigrate } from './legacy-session-restore.ts';
import {
  VIRTUAL_PROVIDER,
  VIRTUAL_MODEL_ID,
  dispatchGroupOf,
  sessionGroupOf,
  type PinHandoff,
  type ServedGroups,
} from './virtual-selection.ts';
import * as metricsModule from './metrics.ts';
import { setPiRegisteredProviders, setModelRegistry } from './metrics.ts';
import { countSessionErrorsSince } from './session-errors.ts';
import { fmt, fmtTime, textOf } from './utils.ts';
import { buildUsageLogEntry, formatCacheStatus } from './cache-stats.ts';
import {
  noteSessionCompaction,
  resetSessionTally,
  runContextCompaction,
  type CompactionRunState,
} from './context-compaction.ts';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { truncateToWidth } from '@earendil-works/pi-tui';
import { fileURLToPath } from 'node:url';
import type { Cache, Config, Metrics } from './types.ts';
import type { SessionEscalation } from './escalation.ts';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { RateLimitManager } from './rate-limit.ts';
import type { Router } from './routing.ts';
import { runInSession, sessionIdOf } from './turn-state.ts';
import { homedir } from 'node:os';
import {
  resolveClassifierLogConfig,
  writeOutcomeRecord,
  type OutcomeParams,
} from './classifier-decision-log.ts';

/**
 * Dependencies createEventHandlers reads from index.ts's extension closure. Exposed as
 * live accessors (getters, plus setters for state the moved code writes), so
 * every read sees the CURRENT closure value — index.ts reassigns cfg/router/
 * managers on reload, and a captured copy would go stale.
 */
interface EventHandlerDeps {
  activeGroup: string | null;
  readonly cache: Cache;
  readonly cfg: Config;
  curModel: string;
  readonly detectGroup: (ref: string) => string | null;
  readonly escalation: SessionEscalation;
  readonly extDir: string;
  readonly getM: (ref: string) => Metrics;
  readonly isLimited: (ref: string) => boolean;
  readonly lastDynamicModel: string;
  readonly load: () => void;
  readonly loadCache: () => void;
  readonly pi: ExtensionAPI;
  /** Pins `set_model_from_group` set during a turn (the selection layer's). */
  readonly pins: PinHandoff;
  /** The group route() last dispatched each session to (the footer's group on router/dynamic). */
  readonly served: ServedGroups;
  readonly rateLimitManager: RateLimitManager;
  readonly recordOk: (ref: string) => void;
  readonly registerGroupModels: (ctx: ExtensionContext) => void;
  readonly router: Router;
  readonly saveCache: () => void;
  readonly scan: (force?: boolean) => Promise<void>;
  sessionAnchorInit: boolean;
  sessionCtx: ExtensionContext | null;
  sessionStart: number;
  statusUpdater: ((key: string, text: string) => void) | null;
  turnStart: number;
  /** ADR-0027 Phase 2: sequence of the current turn (decision-log turn id). */
  turnSeq: number;
  /** M3: model-stream ms booked for this turn (0 when nothing was measured). */
  readonly turnStreamMs: number;
  /** M3: number of streams that contributed to `turnStreamMs`. */
  readonly turnStreamCount: number;
  /** M3: reset the per-turn stream accumulator at the turn boundary. */
  readonly resetTurnStreams: () => void;
  readonly updateErrorStatusLine: () => void;
  readonly updateMetrics: (ref: string, latMs: number, tokens: number, durMs: number) => void;
}

/**
 * Wraps a handler so it runs for the session its context names: the per-session
 * turn state (src/turn-state.ts) is then the one of the session that fired the
 * event, not whichever session started last.
 */
/** Status keys this router sets itself and renders as footer parts. */
const ROUTER_OWN_STATUS_KEYS: ReadonlySet<string> = new Set(['router']);

/**
 * One footer line from pi's extension status map, mirroring pi's built-in
 * footer: sorted by key, newlines/tabs flattened, runs of spaces collapsed.
 * Empty string when nothing (other than the excluded keys) is set.
 */
export function extensionStatusLine(
  statuses: ReadonlyMap<string, string>,
  exclude: ReadonlySet<string>
): string {
  return [...statuses.entries()]
    .filter(([key]) => !exclude.has(key))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, text]) =>
      text
        .replace(/[\r\n\t]/g, ' ')
        .replace(/ +/g, ' ')
        .trim()
    )
    .filter((text) => text.length > 0)
    .join(' ');
}

function inSessionOf<E, R>(
  handler: (ev: E, ctx: ExtensionContext) => R
): (ev: E, ctx: ExtensionContext) => R {
  return (ev, ctx) => runInSession(sessionIdOf(ctx), () => handler(ev, ctx));
}

/**
 * Move a session onto the virtual selection (plan
 * docs/plans/2026-11-21-virtual-models-migration.md step 2, spike condition
 * F7): an old session, whose selection was a group model, so Pi restored the
 * physical model that answered last, or a session that starts on a hidden
 * group model (settings default, `--model`) — src/legacy-session-restore.ts.
 * Select `router/dynamic` — Pi rewrites the branch's last selection — and
 * pin a group other than the classifying one for the next route(). Runs
 * after the group models are registered, so the registry knows the group
 * model.
 */
async function restoreVirtualSelection(
  rt: EventHandlerDeps,
  ctx: ExtensionContext,
  pins: PinHandoff,
  pendingRestore: { ref: string | null }
): Promise<void> {
  // Only a session with a UI (TUI/RPC). pi-subagents starts forked children
  // headless with reason 'startup' and a copy of the parent's branch; a child
  // given exactly the model that answered the parent last would look like
  // Pi's fallback, and its explicit model must win.
  if (ctx.hasUI !== true) return;
  const groups = rt.cfg.model_groups ?? {};
  const groupNames = new Set(Object.keys(groups));
  const branch = ctx.sessionManager?.getBranch?.() ?? [];
  const target = groupSelectionToMigrate(branch, ctx.model, groupNames);
  if (!target) return;
  // Two paths (groupSelectionToMigrate): the session is ON a group model (a
  // fresh start on the settings default or --model, or a resume that
  // restored the group), or Pi fell back from a pre-migration group
  // selection to the physical model that answered last.
  const onGroup = ctx.model?.provider === target.provider && ctx.model?.id === target.modelId;
  const prefix = onGroup
    ? `[router] session on group model ${target.provider}/${target.modelId}:`
    : '[router] resumed session:';
  const selection = ctx.modelRegistry.find(VIRTUAL_PROVIDER, VIRTUAL_MODEL_ID);
  if (!selection) {
    warnLog(`${prefix} router/dynamic is not registered; keeping the model`);
    return;
  }
  const groupModel = ctx.modelRegistry.find(target.provider, target.modelId);
  if (!groupModel) return;
  // ctx.model is a live getter: capture what Pi restored before the switch.
  const restored = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : '(none)';
  // Pi's setModel takes the thinking level from the settings; Pi's resume
  // takes it from the branch. Put the branch's level back after the switch.
  const level = branchThinkingLevel(branch);
  // The switch emits model_select (source "set"): not a user pick.
  pendingRestore.ref = `${VIRTUAL_PROVIDER}/${VIRTUAL_MODEL_ID}`;
  try {
    const ok = await rt.pi.setModel(selection);
    if (!ok) {
      warnLog(`${prefix} could not select router/dynamic again`);
      return;
    }
    // The selected group becomes the next route()'s pin; the classifying
    // group means none, which also releases a pin the branch stored earlier
    // (an explicit `--model dynamic/dynamic` on a pinned branch). Only after
    // the switch: a pin for a failed one would wait in the handoff and fire
    // on a later selection.
    const pin = target.provider === dispatchGroupOf(groups) ? null : target.provider;
    pins.set(sessionIdOf(ctx), pin);
    if (level && rt.pi.getThinkingLevel() !== level) {
      rt.pi.setThinkingLevel(level as Parameters<typeof rt.pi.setThinkingLevel>[0]);
    }
    routerLog(
      onGroup
        ? `[router] session on group model ${target.provider}/${target.modelId} moved to ${VIRTUAL_PROVIDER}/${VIRTUAL_MODEL_ID} (${pin ? `pinned ${pin}` : 'no pin'})`
        : `[router] resumed session: pre-migration selection ${target.provider}/${target.modelId}, routed via ${VIRTUAL_PROVIDER}/${VIRTUAL_MODEL_ID} (Pi restored ${restored})`
    );
  } catch (err: unknown) {
    warnLog(
      `${prefix} selecting router/dynamic failed: ${err instanceof Error ? err.message : textOf(err)}`
    );
  } finally {
    pendingRestore.ref = null;
  }
}

export function createEventHandlers(rt: EventHandlerDeps): void {
  // The group a session_start restore is selecting right now (its
  // model_select is the router's own switch, not a user pick).
  const pendingRestore: { ref: string | null } = { ref: null };
  rt.pi.on(
    'session_start',
    inSessionOf((ev, ctx) => {
      rt.sessionCtx = ctx;
      rt.router.setSessionCtx(ctx);
      setProjectLogDir(ctx.cwd);
      try {
        // Publish the registry FIRST: a host without getRegisteredProviderIds
        // (older than the pinned typings) must not skip setModelRegistry,
        // or registry-based pricing silently degrades (PR #133 review I2).
        setModelRegistry(ctx.modelRegistry);
        const piAiPath = fileURLToPath(import.meta.resolve('@earendil-works/pi-ai'));
        const providerIds = ctx.modelRegistry.getRegisteredProviderIds();
        debugLog(`[diag] pi-ai resolved from: ${piAiPath}`);
        debugLog(
          `[diag] registered providers visible to router: ${[...providerIds].join(', ') || '(none)'}`
        );
        // F11 (2026-09-02): publish pi's registered provider IDs to the metrics
        // module so stripProvider() recognizes pi-managed providers (pi-claude,
        // claude-bridge, extension providers) the router has no static
        // PROVIDER_MAP entry for. Without this, stripProvider leaves the full
        // 'pi-claude/claude-sonnet-5' ref intact and GDPval/price inference
        // never resolves the model id.
        setPiRegisteredProviders(providerIds);
        // Publish pi's modelRegistry so `lookupPrice()`/`getM()` can read the
        // real `Model.cost` for any pi-registered provider. `Model.cost` is a
        // required field populated from the provider's own /v1/models (e.g.
        // requesty reports `input_price`/`output_price`), so the registry is
        // the authoritative price source — more reliable than the router's own
        // fallbacks (cfg.model_metrics / openrouter_pricing / OR-backfill /
        // cfg.providers), which all silently miss providers Pi registered
        // through other channels (extensions, models.json, CLI flags).
        // Uses the same public `ctx.modelRegistry` API the router already uses
        // for `getAvailable()`/`find()` elsewhere — never reads Pi's setup
        // files directly.
      } catch (e) {
        debugLog('[diag] version diagnostics failed:', e);
      }
      rt.load();
      metricsModule.loadModelMap(rt.extDir);
      rt.loadCache();
      // Correlation anchor (review M2): reset ONLY on real user session switches
      // (/new, /resume, /fork) and the FIRST session_start of the process (boot).
      // In-process subagent sessions re-fire session_start with reason 'startup'
      // (pi-subagents child-session.js:287) — resetting there would silently
      // drop the main session's errors from the status count. 'reload' keeps the
      // anchor: the session continues, its errors stay counted.
      const startReason = ev?.reason;
      if (
        !rt.sessionAnchorInit ||
        startReason === 'new' ||
        startReason === 'resume' ||
        startReason === 'fork'
      ) {
        rt.sessionStart = Date.now();
        rt.sessionAnchorInit = true;
        // Fresh-session trigger inputs are PER-SESSION (PR #193 review P2):
        // reset the compaction tally and rebase the step count on the same
        // real-switch reasons — so the handover compaction of `/router fresh`
        // (session_compact fires BEFORE session_start) cannot count into the
        // new session.
        resetSessionTally(compactionState, rt.turnSeq);
      }
      // Capture pi's setStatus ONLY from a ctx that has it — the MAIN session's
      // interactive TUI. A subagent's headless ctx has no setStatus; overwriting
      // the captured updater there would stall the main session's immediate
      // footer refresh. The count itself is rendered by our own footer part
      // (see setFooter below — our footer REPLACES pi's built-in footer, which is
      // the only renderer of extension statuses, review C1), so setStatus is
      // only the immediate-re-render trigger, not the display path. index.ts is
      // not duplicated by the esbuild double-bundle hazard; the BUFFER state
      // stays in the cache object per project rule.
      if (typeof ctx.ui.setStatus === 'function') {
        rt.statusUpdater = (key: string, text: string): void => {
          ctx.ui.setStatus(key, text);
        };
      }
      rt.updateErrorStatusLine();

      rt.escalation.reset();

      rt.registerGroupModels(ctx);
      // pi-subagents children inherit this session's model string, and with
      // router/dynamic that model only exists where THIS extension is loaded
      // (children load no ambient extensions). Register as a required child
      // extension so every native child loads the router too — fail-open
      // (docs/plans/2026-12-13-subagent-required-child-extension.md).
      if (registerRouterAsRequiredChildExtension(sessionIdOf(ctx), routerExtensionEntryPath())) {
        routerLog('registered as a required child extension for pi-subagents children');
      }
      // Returned below: Pi awaits session_start, so a prompt sent right after
      // the start already reaches the restored group.
      const restoring = restoreVirtualSelection(rt, ctx, rt.pins, pendingRestore);
      // scan() swallows per-provider failures by design, but a top-level
      // throw (e.g. from checkScanSanity or saveCache) must not disappear
      // silently (final v1.6.0 review minor #6).
      rt.scan().catch((err) =>
        warnLog(
          `[scan] background scan failed: ${err instanceof Error ? err.message : textOf(err)}`
        )
      );

      // Footer
      ctx.ui.setFooter((tui, theme, fd) => {
        const unsub = fd.onBranchChange(() => tui.requestRender());
        const timer = setInterval(() => tui.requestRender(), 30000);
        return {
          dispose(): void {
            unsub();
            clearInterval(timer);
          },
          invalidate(): void {},
          // Pi's TUI calls render() from its own callbacks (key input, agent
          // events, the 30 s timer), not from inside a router handler, so the
          // ambient session is whichever one the call stack happens to carry.
          // The footer belongs to the session it was built for.
          render(w: number): string[] {
            return runInSession(sessionIdOf(ctx), () => renderFooter(w));
          },
        };

        function renderFooter(w: number): string[] {
          const ref = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : '';
          // ctx.model is the selection — `router/dynamic`, or a group model on
          // a session that never migrated — not the model that served. Show
          // the session's group (sessionGroupOf: on `router/dynamic` the group
          // route() last dispatched to) and the resolved model
          // (lastDynamicModel, updated by driveStream on every successful
          // stream) instead of the selection's id.
          const groupBase = sessionGroupOf(ctx.model, sessionIdOf(ctx), rt.cfg.model_groups ?? {}, {
            served: rt.served,
            pins: rt.pins,
            branch: ctx.sessionManager?.getBranch?.() ?? [],
          });
          const isGroupModel = groupBase !== null;
          const grp = groupBase ?? (ref ? rt.detectGroup(ref) : null);
          const m = ref
            ? rt.getM(isGroupModel && rt.lastDynamicModel ? rt.lastDynamicModel : ref)
            : null;
          const modelDisplay =
            isGroupModel && rt.lastDynamicModel
              ? rt.lastDynamicModel
              : `${ctx.model?.provider ?? '?'}/${ctx.model?.id ?? '?'}`;
          const rStr = theme.fg('accent', `${grp ?? '—'}/${modelDisplay}`);
          const iStr = m ? theme.fg('warning', `int:${m.gdpval}`) : '';
          const tStr = m ? theme.fg('success', `tps:${Math.round(m.throughput_tps)}`) : '';

          let inp = 0,
            out = 0,
            cost = 0,
            stepCost = 0,
            steps = 0;
          let lastUsage: AssistantMessage['usage'] | undefined;
          for (const e of ctx.sessionManager.getBranch()) {
            if (e.type === 'message' && e.message.role === 'assistant') {
              const a = e.message;
              inp += a.usage.input;
              out += a.usage.output;
              cost += a.usage.cost.total;
              stepCost += a.usage.cost.total;
              steps++;
              lastUsage = a.usage;
            } else if (e.type === 'usage') {
              // Usage outside the conversation — Pi's cache warms (kind
              // cache_warm). Pi's own footer counts it in the session totals,
              // and this footer replaces Pi's; it is not a step.
              inp += e.usage.input;
              out += e.usage.output;
              cost += e.usage.cost.total;
            }
          }
          // Phase 5a: context size, cache share of the last step and the
          // average cost per step ("ctx 182.0k · cache 97% · ~$0.03/step").
          const cacheStr = formatCacheStatus(lastUsage, steps, stepCost);
          const u = ctx.getContextUsage(),
            pct = u?.percent ?? 0;
          const pCol = pct > 75 ? 'error' : pct > 50 ? 'warning' : 'success';
          const tok = [
            theme.fg('accent', `${fmt(inp)}/${fmt(out)}`),
            theme.fg('warning', `$${cost.toFixed(2)}`),
            theme.fg(pCol, `${pct.toFixed(0)}%`),
          ].join(' ');
          const el = theme.fg('dim', `⏱${fmtTime(Date.now() - rt.sessionStart)}`);
          const pp = process.cwd().split('/');
          const cwd = theme.fg(
            'muted',
            `⌂ ${pp.length > 2 ? pp.slice(-2).join('/') : process.cwd()}`
          );
          const br = fd.getGitBranch();
          const brS = br ? theme.fg('accent', `⎇ ${br}`) : '';
          const rlN = [...rt.rateLimitManager.getLimits().keys()].filter((r) =>
            rt.isLimited(r)
          ).length;
          const rlS = rlN > 0 ? theme.fg('error', `⛔${rlN}`) : '';
          // Session error counter (review C1): this footer REPLACES pi's
          // built-in footer — the only renderer of ctx.ui.setStatus extension
          // statuses — so the counter MUST be a part here. Same single source
          // of truth as /router errors: entries with ts >= sessionStart.
          const errN = countSessionErrorsSince(rt.cache, rt.sessionStart, process.pid);
          const errS = errN > 0 ? theme.fg('error', `⚠${errN} err`) : '';

          const sep = theme.fg('dim', ' | ');
          const parts = [rStr];
          if (iStr && tStr) parts.push(`${iStr} ${tStr}`);
          parts.push(tok);
          if (cacheStr) parts.push(theme.fg('dim', cacheStr));
          parts.push(el, cwd);
          if (brS) parts.push(brS);
          if (rlS) parts.push(rlS);
          if (errS) parts.push(errS);
          const lines = [truncateToWidth(parts.join(sep), w)];
          // Status texts of OTHER extensions (ctx.ui.setStatus). Pi's built-in
          // footer rendered these on their own line, sorted by key; this footer
          // replaces it, so it must do the same. The router's own 'router' key
          // is skipped: its error count is already the errS part above.
          const extLine = extensionStatusLine(fd.getExtensionStatuses(), ROUTER_OWN_STATUS_KEYS);
          if (extLine) lines.push(truncateToWidth(extLine, w, theme.fg('dim', '...')));
          return lines;
        }
      });
      return restoring;
    })
  );

  /** ADR-0027 Phase 2: append an outcome record when the decision log is on. */
  const emitOutcome = (p: OutcomeParams): void => {
    const log = resolveClassifierLogConfig(rt.cfg?.classifier?.log);
    if (!log) return;
    writeOutcomeRecord(p, homedir(), log);
  };

  rt.pi.on(
    'model_select',
    inSessionOf((ev, ctx) => {
      const ownRestore = pendingRestore.ref === `${ev.model.provider}/${ev.model.id}`;
      if (ev.source !== 'restore' && !ownRestore) {
        rt.activeGroup = null;
        // /model path: the user picked a model for this turn — that IS the turn's outcome.
        emitOutcome({
          turn: `${sessionIdOf(ctx) ?? 'default'}#${rt.turnSeq}`,
          ref: `${ev.model.provider}/${ev.model.id}`,
          via: 'model_select',
          outcome: 'ok',
          ms: 0,
        });
      }
      rt.curModel = `${ev.model.provider}/${ev.model.id}`;
    })
  );
  // Hint cooldown state for cache-aware compaction (Phase 5b): without it,
  // a long over-soft session with a cold cache would notify on EVERY turn
  // boundary. Owned here because it must survive the Router reloads.
  const compactionState: CompactionRunState = {
    lastHintAt: 0,
    compactionsRun: 0,
    turnSeqAtStart: 0,
  };

  // Completed compactions feed the fresh-session trigger (step 5c): a single
  // counting point in noteSessionCompaction — 5b's own compactions, manual
  // /compact and /router fresh all land here exactly once.
  rt.pi.on('session_compact', () => noteSessionCompaction(compactionState));

  rt.pi.on(
    'turn_start',
    inSessionOf((_ev, ctx) => {
      rt.turnStart = Date.now();
      rt.turnSeq = rt.turnSeq + 1; // ADR-0027 Phase 2: mint the turn's log id
      // M3: the latency sample of this turn is the sum of its model streams,
      // not the turn wall time (tool runs and delegation sub-calls inflated
      // it). Reset the accumulator at the boundary so a turn whose turn_end
      // never fires cannot leak its streams into the next turn.
      rt.resetTurnStreams?.();
      // Mark the turn boundary on the router so the first setCurModel() of
      // this turn re-pins the driving ref (a nested delegation stream must
      // not be able to overwrite the pin — see Router.noteTurnStart).
      rt.router.noteTurnStart(rt.turnStart);
      if (ctx.model) rt.curModel = `${ctx.model.provider}/${ctx.model.id}`;
      // Cache-aware compaction (Phase 5b): evaluated ONLY here — at the turn
      // boundary, before the prompt is processed, never between tool steps
      // (owner decision 2026-10-05). Fire-and-forget inside.
      runContextCompaction({
        ctx,
        cfg: rt.cfg,
        activeGroup: rt.activeGroup,
        usageLog: rt.cache.usage_log,
        state: compactionState,
        stepsThisSession: rt.turnSeq - compactionState.turnSeqAtStart,
      });
    })
  );

  rt.pi.on(
    'turn_end',
    inSessionOf((ev, ctx) => {
      if (!rt.curModel || !rt.turnStart) return;
      const turnMs = Date.now() - rt.turnStart,
        msg = ev.message;
      // M3 (plan 2026-11-07-turn-latency-tool-time.md): the per-model latency
      // and throughput sample is the time spent in MODEL STREAMS, not the
      // whole turn — a 30 s bulk_read sub-call or a slow tool must not land on
      // the model that merely answered. Fail-open: a turn with no measured
      // stream (a fixed-session model the router never streamed, or a harness
      // without the accumulator) keeps the old turn-level sample rather than
      // dropping the sample entirely.
      const streamMs = rt.turnStreamMs ?? 0;
      const ms = streamMs > 0 ? streamMs : turnMs;
      // ADR-0027 Phase 2: a turn that streamed gets an outcome record; a turn
      // that never streamed (no model the router drove) gets none.
      const streamed = (rt.turnStreamCount ?? 0) > 0;
      if (streamed) {
        emitOutcome({
          turn: `${sessionIdOf(ctx) ?? 'default'}#${rt.turnSeq}`,
          ref: rt.curModel,
          via: 'stream',
          outcome: 'ok',
          ms,
        });
      }

      // ── Session Escalation Logic ────────────────────────────────────────
      if (msg?.role === 'user' || msg?.role === 'assistant') {
        const content =
          typeof msg.content === 'string'
            ? msg.content
            : (msg.content ?? [])
                .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
                .map((b) => b.text)
                .join('');
        rt.escalation.recordTurn(
          msg.role === 'user' ? content : '',
          msg.role === 'assistant' ? content : ''
        );
      }

      // ── Metrics & Usage Logging ─────────────────────────────────────────
      // A FAILED turn (stopReason 'error'/'aborted' — pi's agent loop emits
      // turn_end for those too, and the router's all-candidates-failed path
      // ends the proxy with a synthetic error message) is NOT a model
      // success: recordOk() would close the provider's circuit breaker
      // (ADR-0026 D5), clear the ref's health streak and blocklist entry and
      // reset the rate-limit counter right after the cascade failed on that
      // provider — release review 2026-11-08 lane B finding I1. The error
      // text is router narration, not model output, so no metrics/usage
      // either.
      const failedTurn =
        msg?.role === 'assistant' &&
        ((msg as { stopReason?: string }).stopReason === 'error' ||
          (msg as { stopReason?: string }).stopReason === 'aborted');
      if (msg?.role === 'assistant' && !failedTurn) {
        // Factual stream ref of THIS turn (review I1): curModel stays the
        // virtual group ref ('standard/standard') in group sessions — keying
        // usage_log by it made the /router cost windows structurally all-zero
        // (getUsage filters by real model refs). getCurModel(turnStart) is the
        // same factual-ref source the expensive-model read block uses; falls
        // back to curModel for non-routed sessions where they coincide.
        const factualRef = rt.router.getCurModel(rt.turnStart) || rt.curModel;
        const a = msg;
        // Real usage entry (Phase 5a): tokens = input + output + cacheRead +
        // cacheWrite — input alone excluded the cached bulk of a long context
        // (~40x undercount). Null when the provider reported no usage.
        const usageEntry = buildUsageLogEntry(factualRef, a.usage, Date.now());
        const realTok = usageEntry?.tokens ?? 0;
        const txt =
          typeof msg.content === 'string'
            ? msg.content
            : (msg.content ?? [])
                .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
                .map((b) => b.text)
                .join('');
        // usage_log basis (review I1): REAL tokens when the provider reported
        // usage (the old text.length/4 was an output-only approximation that
        // understated the blended-price estimate badly); text/4 remains a
        // last-resort fallback for usage-less messages.
        const tok = realTok > 0 ? realTok : Math.ceil(txt.length / 4);
        if (tok > 0) {
          // Throughput basis: tokens the model PRODUCED/consumed fresh. Cache
          // reads are served from the provider cache, not generated — feeding
          // them in would inflate tps (and cache.benchmarks) ~40x.
          const tpsTok = a.usage ? Math.max(0, (a.usage.input || 0) + (a.usage.output || 0)) : 0;
          rt.updateMetrics(factualRef, ms, tpsTok > 0 ? tpsTok : tok, ms);
          rt.recordOk(factualRef);
          // Log usage
          rt.cache.usage_log ??= [];
          rt.cache.usage_log.push(usageEntry ?? { ref: factualRef, tokens: tok, ts: Date.now() });
          // Trim log to last 30 days
          const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
          rt.cache.usage_log = rt.cache.usage_log.filter((e) => e.ts > cutoff);
          // Real-token cost tracking (review I2): the old selection-time calls
          // passed hardcoded 1000/500 per request — fabricated data in an audit
          // report. Track once per COMPLETED turn with measured in/out tokens;
          // turns whose provider reported no usage are not tracked at all
          // rather than fabricated.
          if (realTok > 0) {
            costTracker.trackRequest(
              factualRef,
              a.usage.input,
              a.usage.output,
              a.usage.cacheRead ?? 0,
              a.usage.cacheWrite ?? 0
            );
          }
        }
      }
    })
  );

  // ── Pre-call read block (shunt Layer 1, ADR-0007 revision 2026-09-20) ──
  // A full-file read (no offset/limit) of a file above delegation.block_lines
  // (default 350, shunt's SHUNT_MIN_LINES) is blocked BEFORE execution and
  // redirected to bulk_read / a targeted read. Fail-open: every miss passes.
  rt.pi.on(
    'tool_call',
    inSessionOf((ev) => {
      // Layer 1 (ADR-0007 escalation, 2026-09-26): the factual stream ref
      // (set by the stream orchestrator for THIS turn) — not the session's
      // group provider. A fixed-session model that never routed falls back
      // to the session ref (model_select/turn_start).
      //
      // resolveReadBlockStreamRef prefers the turn's PINNED driving ref over
      // the live ref: a nested bulk_reader delegation stream sets the live ref
      // to a cheap ref mid-turn, after which the live ref alone would let the
      // expensive model's own full-file reads pass the block. Both fall back to
      // the session ref; '' (nothing pinned/stale) fails open to size-only.
      const streamRef = resolveReadBlockStreamRef(rt.router, rt.turnStart, rt.curModel);
      // Live membership source (ADR-0007 live fix, 2026-09-26): cfg may be the
      // STATIC config (no materialized model_groups[].models) or a stale scan
      // snapshot — the cfg check alone never matched live and Layer 1 was a
      // no-op (exposed by the HINT group test). getTopModels is the Router's
      // live group resolution (display path, ignores allow-lists) and reflects
      // what can actually drive each expensive group. try/catch → fail-open.
      const block = checkReadBlock(ev, rt.cfg, streamRef, (group) => {
        try {
          const { models } = rt.router.getTopModels(group, 200);
          return (models ?? []).map((m) => m.ref);
        } catch {
          return [];
        }
      });
      if (block) {
        routerLog(
          (block as { expensive?: boolean }).expensive
            ? `[bulk_read] blocked a full-file read by expensive model "${streamRef}" — redirected to bulk_read/targeted read`
            : `[bulk_read] blocked a full-file read of "${textOf((ev as { input?: { path?: unknown } })?.input?.path)}" — redirected to bulk_read/targeted read`
        );
        return block;
      }
      return undefined;
    })
  );

  rt.pi.on(
    'tool_result',
    inSessionOf(async (ev, ctx) => {
      // ── Enforced delegation (ADR-0007, revised 2026-09-20) ──────────────
      // Shrink oversized `read` results with a cheap summarizer (routed via
      // the delegation group — default bulk_reader) BEFORE the main model
      // sees them. Strictly fail-open: undefined → original passes through.
      // The sub-call streams through the router's own groupStream/driveStream,
      // so it runs inside a sub-call scope: otherwise the summarizer ref
      // becomes the TURN's model and the next tool follow-up step starts on it
      // (live incident 2026-11-03 — a GLM-driven planning turn continued on the
      // free bulk_reader model, fell through 429s to openrouter/free and stayed
      // there). The scope also keeps curModel on the turn's model, so turn_end
      // attributes usage to it. See src/subcall-scope.ts.
      const replacement = await runAsSubCall(() =>
        handleReadDelegation(ev, ctx, rt.cfg, routerLog)
      );
      if (replacement) return replacement;

      // The rate-limit branch that lived here since the initial release
      // (`txt.includes('429')` → recordLimit(curModel), later narrowed to
      // isToolResultRateLimitText) was REMOVED (roborev job 703, finding 1,
      // option a). Tool results are command output — a curl'd 429 from an
      // unrelated host, a failing vitest run printing "rate_limit_exceeded",
      // a subagent child hitting ITS five_hour limit — and none of it is
      // evidence that the CURRENT model is rate-limited, so attributing a
      // hard cooldown + key rotation to it was wrong no matter how narrow
      // the pattern table got. Genuine provider limits arrive as error
      // EVENTS ONLY (isRateLimitText in consumeWithDetection — including
      // pi-claude-bridge's "Claude rate limit …" error events); text_delta is
      // deliberately NOT scanned (d391a73: model prose is never evidence of a
      // rate limit). Pinned by test/tool-result-rate-limit.test.ts.
      // All non-delegation paths intentionally fall through with no replacement.
      return undefined;
    })
  );

  let turns = 0;
  rt.pi.on(
    'turn_end',
    inSessionOf(() => {
      if (++turns % 10 === 0) rt.saveCache();
    })
  );
  rt.pi.on(
    'session_shutdown',
    inSessionOf((_ev, ctx) => {
      // Drop our required-child-extension entry with the session, so the
      // registration never outlives it
      // (docs/plans/2026-12-13-subagent-required-child-extension.md).
      disposeRouterRequiredChildExtension(sessionIdOf(ctx));
      rt.saveCache();
    })
  );
}
