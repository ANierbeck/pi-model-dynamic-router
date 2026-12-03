// Classifier decision log (docs/plans/2026-10-08-classifier-decision-log.md).
//
// WHY: router.log proves that the classifier *chain* is healthy (latency,
// fallbacks), but nothing records *what* was decided from *what input* —
// accuracy is invisible, and a second classifier (Laya) could not be
// compared against the known one fairly (shadow comparison needs identical
// inputs and the known chain's per-candidate outcomes). This module adds
// exactly that record, one JSONL line per classifyPrompt call, fail-open.
//
// PRIVACY: the file lives in the user's home and receives prompts, so it is
// created with mode 0600 and `store_text` gates every prompt-derived string:
// "none" (default) stores only lengths and a sha prefix — enough to join
// records and spot duplicates, nothing reconstructable; "full" is the
// replay mode the owner enables locally.

import { createHash } from 'node:crypto';
import { appendRotating, procTag } from './logger.ts';
import type { ClassifierLogConfig, GroupPool, PoolCandidate } from './types.ts';

export const DECISION_LOG_VERSION = 1;

/** One candidate attempt inside an LLM chain. */
export interface DecisionAttempt {
  /** Provider/model ref, or `ollama/<id>` on the local path. */
  ref: string;
  /** ok | failed | skipped */
  outcome: 'ok' | 'failed' | 'skipped';
  /** Machine-classified failure reason; never the raw body (may echo secrets). */
  why?:
    | 'timeout'
    | 'http-429'
    | 'http-4xx'
    | 'http-5xx'
    | 'empty-reply'
    | 'unparseable'
    | 'invalid-category'
    | 'no-credentials'
    | 'not-in-registry';
  /** Wall time of the attempt in ms. */
  ms?: number;
}

/** Coarse failure classification for an error string/body (no raw text stored). */
export function classifyError(raw: string): DecisionAttempt['why'] {
  const s = raw.toLowerCase();
  if (/abort|timeout|timed out|etimedout|deadline/.test(s)) return 'timeout';
  // "quota" is read as a transient limit (the chain exempts it from health
  // learning); a permanently exhausted quota is retried on every classification.
  if (/\b429\b|rate limit|quota/.test(s)) return 'http-429';
  if (/\b40[0-9]\b|\b41[0-9]\b|\b42[0-9]\b/.test(s)) return 'http-4xx';
  if (/\b5[0-9][0-9]\b|internal server|upstream/.test(s)) return 'http-5xx';
  return 'unparseable';
}

/** Input facts about the prompt (no text at `store_text: "none"`). */
export interface DecisionInput {
  chars: number;
  words: number;
  /** First 12 hex chars of sha256(prompt) — dedupe/join key, not reversible. */
  sha: string;
  text: null | { prompt: string; previousUserMessage?: string; lastAssistantSnippet?: string };
  context: {
    hasContextBlock: boolean;
    lastCategory?: string | null;
    isCompaction?: boolean;
    hasHistory: boolean;
  };
}

/**
 * Stages whose records never routed a prompt: the pool snapshot, the live A/B
 * comparator, and the momentum observations. Every reader that counts
 * decisions (turn join, failover walk, pool replay, shadow stats) skips them —
 * a stage that is added without joining this set inflates those numbers.
 */
export const NON_ROUTING_STAGES: ReadonlySet<string> = new Set([
  'pool',
  'comparator',
  'observation',
  'observation-comparator',
  // Phase 2/4 records (ADR-0027): they describe a decision that was made
  // (a turn outcome, a route correction) instead of making one.
  'outcome',
  'route-correction',
]);

/**
 * True exactly for records whose stage routed (or could have routed) a
 * prompt. The single source of truth for every reader that counts or joins
 * decisions: turn join, failover walk, pool replay, shadow/pair stats and the
 * replay corpus. A stage that joins NON_ROUTING_STAGES later is skipped by all
 * of them at once.
 */
export function isRoutingRecord(rec: { stage: string }): boolean {
  return !NON_ROUTING_STAGES.has(rec.stage);
}

/**
 * Stages whose records are not classification records: they carry their own
 * shape and their own join (ADR-0027 Phase 2/4). The decision-log reader
 * returns classification and pool records only, so it skips exactly these.
 *
 * Not the same question as NON_ROUTING_STAGES: a pool record never routed a
 * prompt either, but it is still a record the reader hands out.
 */
export const NON_CLASSIFICATION_STAGES: ReadonlySet<string> = new Set([
  'outcome',
  'route-correction',
]);

export interface DecisionRecord {
  v: number;
  ts: string;
  proc: string;
  /** ADR-0027 Phase 2: the turn this classification belongs to, minted by the
   * stream orchestrator (`<session>#<seq>`), null when the caller did not
   * mint one. Join key for outcome/correction records of the turn. */
  turn?: string | null;
  /** ADR-0027 Phase 4: what the shadow classifier(s) said about the same
   * input. Present (possibly empty) when a shadow ran; the record is flushed
   * when the shadow settles or times out. Never present for HINT prompts. */
  shadow?: DecisionShadowEntry[];
  /** hint | compaction | momentum | cache | laya | llm-local | llm-cloud | static | fallback |
   * comparator — the DETACHED background chain of the live A/B snapshot (owner
   * decision 2026-10-25): written only when a Laya answer took the
   * route, `compare_in_background` is set, and the chain it replaced answered.
   * Same `input.sha` as the `laya` record of that classification — the pairing
   * key for evaluation. Never routed.
   * observation / observation-comparator — Laya's answer and the chain's answer
   * for a short MOMENTUM prompt (`integrations.laya.observe_momentum`, owner go
   * 2026-10-29). The prompt itself was routed by momentum (stage `momentum`,
   * same `input.sha`); these records say what the classifiers would have
   * decided without it. Never routed, `laya.acted` is always false. */
  stage: string;
  /** Model ref that produced the final classification (null for static/fallback). */
  answered_by: string | null;
  /** Chain of candidate attempts, in order, including skips (LLM stages only). */
  chain: DecisionAttempt[];
  /** Where a cache entry came from (`cloud:<ref>` etc.) — cache hits only. */
  cache_origin: string | null;
  /** The classification as the model returned it, before post-processing. */
  raw: null | { category: string | null; confidence: number | null; reason: null | string };
  /** The session's previous category before this classification — sticky
   * context, needed to evaluate 'continue' answers against the group they
   * would have kept (shadow monitoring, plan 2026-10-15). */
  prev: null | { category: string | null; group: string | null };
  /** The classification actually applied, with the routed group. */
  final: {
    category: string | null;
    group: string | null;
    hint: null | { type: string; target: string };
    reason: null | string;
  };
  /** Post-processing applied between raw and final. */
  steps: string[];
  /** Total classifyPrompt time in ms. */
  ms: number;
  /**
   * What the Laya stage said about this input - present whenever the stage
   * answered, in ANY mode (omitted otherwise, so older records and runs
   * without the stage are unchanged). `acted: false` is the shadow-mode
   * comparison data (ADR-0027 Phase 4): same input, what Laya would have said
   * next to what the chain actually decided in `final`. Also logged when the
   * answer fell through (low confidence / `fallback`) - calibration needs
   * those cases most.
   */
  laya?: LayaObservation;
  input: DecisionInput;
}

export interface LayaObservation {
  /** `laya:<model>@<version>` as the sidecar reported it, else `laya:<checkpoint>` as configured. */
  ref: string;
  /**
   * Where `ref` came from: `reported` = the sidecar's GET /health,
   * `configured` = the user's `checkpoint` string (no usable /health). Absent
   * on records written before 2026-11-08, which were all `configured`.
   */
  identity?: 'reported' | 'configured';
  category: string;
  confidence: number;
  /**
   * Full class distribution of the answer (label -> probability, as the
   * sidecar reports it). The winning label's confidence alone cannot be
   * calibrated against owner labels; the distribution can (temperature /
   * class-bias fits, per-class precision). The sidecar contract requires it
   * (`classifyWithLayaRaw` rejects answers without it); absent only on records
   * written before the field existed, and when the distribution is malformed
   * (see `validLayaDistribution`).
   */
  probabilities?: Record<string, number>;
  /** True only when this answer became the classification (active mode, vetted). */
  acted: boolean;
  /** Wall time of the whole stage (probe included when it ran). */
  ms: number;
}

/** Mutable per-call trace threaded through the classifier via AsyncLocalStorage. */
export interface ClassificationTrace {
  chain: DecisionAttempt[];
  raw: DecisionRecord['raw'];
  steps: string[];
  cacheOrigin: string | null;
  /** Ref of the model that answered (updated by noteSource). */
  answeredBy: string | null;
  /** Laya stage observation, set by the chain when the stage answered. */
  laya?: LayaObservation;
}

export function newTrace(): ClassificationTrace {
  return { chain: [], raw: null, steps: [], cacheOrigin: null, answeredBy: null };
}

const sha = (s: string): string =>
  createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 12);

export function decisionLogPath(home: string): string {
  return `${home}/.pi/logs/classifier-decisions.jsonl`;
}

/** Normalized logging config; null = off (absent/disabled/`options.cfg` undefined). */
export function resolveClassifierLogConfig(
  cfgBlock: ClassifierLogConfig | undefined
): { store: 'none' | 'snippet' | 'full'; maxBytes: number; keep: number } | null {
  if (!cfgBlock?.enabled) return null;
  const store =
    cfgBlock.store_text === 'snippet' || cfgBlock.store_text === 'full'
      ? cfgBlock.store_text
      : 'none';
  return {
    store,
    maxBytes: cfgBlock.max_bytes && cfgBlock.max_bytes > 0 ? cfgBlock.max_bytes : 20 * 1024 * 1024,
    keep: cfgBlock.keep && cfgBlock.keep > 0 ? cfgBlock.keep : 3,
  };
}

function storeInput(
  log: { store: 'none' | 'snippet' | 'full' },
  prompt: string,
  context:
    | { previousUserMessage?: string | undefined; lastAssistantSnippet?: string | undefined }
    | undefined
): DecisionInput['text'] {
  if (log.store === 'full') {
    return {
      prompt,
      ...(context?.previousUserMessage ? { previousUserMessage: context.previousUserMessage } : {}),
      ...(context?.lastAssistantSnippet
        ? { lastAssistantSnippet: context.lastAssistantSnippet }
        : {}),
    };
  }
  if (log.store === 'snippet') return { prompt: prompt.slice(0, 120) };
  return null;
}

export interface RecordParams {
  prompt: string;
  stage: string;
  turn?: string | null;
  trace: ClassificationTrace;
  prev?: { category: string | null; group: string | null } | null;
  final: {
    category: string | null;
    group: string | null;
    hint: null | { type: string; target: string };
    reason: string | null;
    confidence?: number | null;
  };
  // Structural subset of the classifier's ClassificationContext (imported
  // structurally, not by name — content-classifier imports this module).
  context:
    | {
        previousUserMessage?: string | undefined;
        lastAssistantSnippet?: string | undefined;
        lastCategory?: string | undefined;
        isCompaction?: boolean | undefined;
      }
    | undefined;
  ms: number;
  cfgBlock: ClassifierLogConfig | undefined;
  home: string;
}

export function buildDecisionRecord(p: RecordParams): DecisionRecord {
  const log = resolveClassifierLogConfig(p.cfgBlock)!;
  const reasonsAllowed = log.store !== 'none';
  // buildContextBlock returns a block only when at least one of the two
  // history texts is non-empty — an empty string must fall through, so `||`
  // (not `??`) is the correct operator here.
  // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
  const hasHistoryText = !!(p.context?.previousUserMessage || p.context?.lastAssistantSnippet);
  return {
    v: DECISION_LOG_VERSION,
    ts: new Date().toISOString(),
    proc: procTag(),
    stage: p.stage,
    turn: p.turn ?? null,
    answered_by: p.trace.answeredBy,
    chain: p.trace.chain,
    cache_origin: p.trace.cacheOrigin,
    raw: p.trace.raw && {
      category: p.trace.raw.category ?? null,
      confidence: p.trace.raw.confidence ?? null,
      reason: reasonsAllowed ? p.trace.raw.reason : null,
    },
    prev: p.prev ? { category: p.prev.category ?? null, group: p.prev.group ?? null } : null,
    final: {
      category: p.final.category,
      group: p.final.group,
      hint: p.final.hint,
      reason: reasonsAllowed ? p.final.reason : null,
    },
    steps: p.trace.steps,
    ms: p.ms,
    ...(p.trace.laya ? { laya: p.trace.laya } : {}),
    input: {
      chars: p.prompt.length,
      words: p.prompt.trim() ? p.prompt.trim().split(/\s+/).length : 0,
      sha: sha(p.prompt),
      text: storeInput(log, p.prompt, p.context),
      context: {
        // buildContextBlock returns a block only when at least one of the
        // two history texts exists — same condition here.
        hasContextBlock: hasHistoryText,
        lastCategory: p.context?.lastCategory ?? null,
        isCompaction: !!p.context?.isCompaction,
        hasHistory: hasHistoryText,
      },
    },
  };
}

// ── Phase 2 records: outcome + correction (ADR-0027) ────────────────────────

/** What a turn's classification LED TO. Emitted from the stream-finish,
 * model_select (/model) and MHINT paths — `via` says which. A turn that never
 * streamed emits none. */
export interface DecisionOutcomeRecord {
  v: number;
  ts: string;
  proc: string;
  stage: 'outcome';
  turn: string | null;
  /** Model that served (or was pinned for) the turn. */
  ref: string;
  via: 'stream' | 'model_select' | 'mhint';
  outcome: 'ok' | 'failed';
  ms: number;
  error?: string;
}

export interface OutcomeParams {
  turn: string | null;
  ref: string;
  via: DecisionOutcomeRecord['via'];
  outcome: DecisionOutcomeRecord['outcome'];
  ms: number;
  error?: string;
}

export function buildOutcomeRecord(p: OutcomeParams): DecisionOutcomeRecord {
  return {
    v: DECISION_LOG_VERSION,
    ts: new Date().toISOString(),
    proc: procTag(),
    stage: 'outcome',
    turn: p.turn ?? null,
    ref: p.ref,
    via: p.via,
    outcome: p.outcome,
    ms: p.ms,
    ...(p.error ? { error: p.error } : {}),
  };
}

/** A group HINT on a later turn corrected the previous turn's route. */
export interface DecisionCorrectionRecord {
  v: number;
  ts: string;
  proc: string;
  stage: 'route-correction';
  /** The turn the HINT appears on. */
  turn: string | null;
  /** The turn being corrected. */
  prevTurn: string | null;
  from: { group: string | null; ref: string | null };
  to: { group: string | null; ref: string | null };
  via: 'hint';
}

export interface CorrectionParams {
  turn: string | null;
  prevTurn: string | null;
  from: { group: string | null; ref: string | null };
  to: { group: string | null; ref: string | null };
}

export function buildCorrectionRecord(p: CorrectionParams): DecisionCorrectionRecord {
  return {
    v: DECISION_LOG_VERSION,
    ts: new Date().toISOString(),
    proc: procTag(),
    stage: 'route-correction',
    turn: p.turn ?? null,
    prevTurn: p.prevTurn ?? null,
    from: p.from,
    to: p.to,
    via: 'hint',
  };
}

// ── Phase 4: shadow entries on the classification record ────────────────────

/** One settled shadow run: the answer, or the swallowed error. */
export interface DecisionShadowEntry {
  name: string;
  category?: string;
  confidence?: number;
  reason?: string | null;
  ms?: number;
  error?: string;
}

export type DecisionLogRecord =
  | DecisionRecord
  | DecisionPoolRecord
  | DecisionOutcomeRecord
  | DecisionCorrectionRecord;

export function writeOutcomeRecord(
  params: OutcomeParams,
  home: string,
  log: { maxBytes: number; keep: number }
): void {
  try {
    const rec = buildOutcomeRecord(params);
    appendRotating(decisionLogPath(home), JSON.stringify(rec), log, 0o600);
  } catch {
    /* fail-open, same as writeDecisionRecord */
  }
}

export function writeCorrectionRecord(
  params: CorrectionParams,
  home: string,
  log: { maxBytes: number; keep: number }
): void {
  try {
    const rec = buildCorrectionRecord(params);
    appendRotating(decisionLogPath(home), JSON.stringify(rec), log, 0o600);
  } catch {
    /* fail-open */
  }
}

/** Append one record, never throwing (fail-open: logging must not break routing). */
export function writeDecisionRecord(
  rec: DecisionRecord,
  home: string,
  log: { maxBytes: number; keep: number }
): void {
  try {
    appendRotating(decisionLogPath(home), JSON.stringify(rec), log, 0o600);
  } catch {
    // Unwritable location, full disk, another process rotating: swallow.
    // The classification is worth more than its log line.
  }
}

/**
 * The decision-time candidate pool, one record per group resolution that
 * drives a stream (route 2 of the pool replay, ADR-0027 log): written to the
 * same jsonl as the decision records, ordered right after the decision of
 * the same turn (classification → resolve → stream). Correlation key with
 * the decision record: `proc` + group + timestamp; the record deliberately
 * carries NO `input` (no prompt, no sha) — readers without an `input.sha`
 * are pool records and have nothing to join on (readDecisions lives in
 * scripts/turn-decision-join.ts).
 */
export interface DecisionPoolRecord {
  v: number;
  ts: string;
  proc: string;
  stage: 'pool';
  group: string;
  method: string;
  candidates: PoolCandidate[];
}

export function buildPoolRecord(pool: GroupPool): DecisionPoolRecord {
  return {
    v: DECISION_LOG_VERSION,
    ts: new Date().toISOString(),
    proc: procTag(),
    stage: 'pool',
    group: pool.group,
    method: pool.method,
    candidates: pool.candidates,
  };
}

/** Append one pool record; fail-open like writeDecisionRecord. */
export function writePoolRecord(
  rec: DecisionPoolRecord,
  home: string,
  log: { maxBytes: number; keep: number }
): void {
  try {
    appendRotating(decisionLogPath(home), JSON.stringify(rec), log, 0o600);
  } catch {
    // Same contract as writeDecisionRecord: logging never breaks routing.
  }
}

// ── reading the log ───────────────────────────────────────────────────────────

/** Time window for the readers, epoch ms, both bounds inclusive. */
export interface LogBounds {
  since?: number;
  until?: number;
}

/**
 * Every parseable record of a decision-log text, in file order. The one parser
 * for the JSONL lines: the script reader (scripts/lib/decision-log.ts) and the
 * /router classifier summary (src/classifier-summary.ts) both call it.
 *
 * Contract:
 * - a blank line is skipped;
 * - a line that is not valid JSON is skipped (the log is appended to while it
 *   is read, so a torn last line is normal, not an error);
 * - a line that parses to a non-object is skipped;
 * - with bounds, a record whose `ts` is unparseable is skipped (it cannot be
 *   placed in time); without bounds it is kept.
 *
 * Pool records have no `input` block and are returned as they are.
 */
export function parseDecisionLogText(text: string, bounds: LogBounds = {}): DecisionLogRecord[] {
  const out: DecisionLogRecord[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const rec = parsed as DecisionLogRecord;
    if (bounds.since !== undefined || bounds.until !== undefined) {
      const ts = Date.parse(String(rec.ts));
      if (Number.isNaN(ts)) continue;
      if (bounds.since !== undefined && ts < bounds.since) continue;
      if (bounds.until !== undefined && ts > bounds.until) continue;
    }
    out.push(rec);
  }
  return out;
}
