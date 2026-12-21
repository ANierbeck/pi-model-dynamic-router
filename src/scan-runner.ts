/**
 * Model scan pipeline, extracted from index.ts (refactor plan
 * 2026-10-02, task 4): populateLlmMatches (LLM-based gdpval matching for
 * unscored refs), extractGdpvalScores (Artificial Analysis
 * HTML/JSON), fetchJson, and scan() itself. cfg/scanning are reached as
 * live accessors — the plan's 'cfg passed as a getter' rule. Pure code
 * motion; function bodies unchanged.
 */

import { extractEvaluationCatalog, extractModelsPageRecords } from './aa-models-page.ts';
import { extractCapabilities } from './capabilities.ts';
import { buildCapabilityProfiles } from './capability-columns.ts';
import { probeAndCache } from './classifier-cloud-probe.ts';
import { probeLocalClassifierCandidates } from './classifier-local-probe.ts';
import { callOllama, isOllamaAvailable } from './ollama-utils.ts';
import { type LocalLlmDeps, callLocalLlm } from './local-llm.ts';
import { routerLog, warnLog } from './logger.ts';
import * as metricsModule from './metrics.ts';
import { isPlausibleMatch, type GdpvalEntry, matchModelsWithLLMBatched } from './model-matcher.ts';
import { estimateOllamaModelsGdpvalAsSlugs } from './ollama-gdpval.ts';
import { redundantAliasProviders, pruneRedundantCacheEntries } from './provider-shadow.ts';
import { PROVIDER_MAP } from './providers.ts';
import {
  applyScrape,
  DEFAULT_SCORE_RETENTION,
  formatScrapeSummary,
  VERSION_BUMP_RETENTION,
  SCORE_STORES,
  type ScoreRetentionPolicy,
  type ScoreStoreName,
  type ScrapeSummary,
} from './score-store-diff.ts';
import type { Cache, ModelCapabilities, Config, UnjoinedGdpvalRow } from './types.ts';
import type {
  Api,
  AssistantMessage,
  Context,
  Model,
  ModelsSimpleStreamOptions,
} from '@earendil-works/pi-ai';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { CacheManager } from './cache.ts';
import { textOf } from './utils.ts';

/**
 * Dependencies createScanRunner reads from index.ts's extension closure. Exposed as
 * live accessors (getters, plus setters for state the moved code writes), so
 * every read sees the CURRENT closure value — index.ts reassigns cfg/router/
 * managers on reload, and a captured copy would go stale.
 */
interface ScanRunnerDeps {
  readonly cache: Cache;
  readonly cacheManager: CacheManager;
  readonly cfg: Config;
  readonly GDPVAL_URL: string;
  /** AA's leaderboard page: the id -> slug map the GDPval join reads (optional; fail-open). */
  readonly LEADERBOARD_MODELS_URL?: string | undefined;
  readonly generateDynamicConfig: (force?: boolean) => Promise<void>;
  readonly MODELS_TTL: number;
  readonly saveCache: () => void;
  scanning: boolean;
  readonly sessionCtx: ExtensionContext | null;
}

/**
 * Extraction version of the AA scraper. Bumped whenever extractGdpvalScores /
 * extractGdpvalProvenance semantics change; a cache scraped under an older
 * version forces ONE fresh scrape (needsGdpvalScrape) so the fixed extractor
 * refreshes cache.gdpval_scores (Sourcery PR #66 round: stale qwen3-8-27b:
 * 580, low-variant labelKeys, missing provenance). Since the 2026-12-21
 * retention fix a scrape is applied as a diff: changed rows are overwritten
 * at once, but a junk key the fixed extractor no longer emits is only
 * dropped once it has aged out (applyScrape, src/score-store-diff.ts).
 *
 *   5 — the identity join (docs/plans/2026-12-21-gdpval-identity-join.md):
 *       Format B rows join through the page's pairs, AA's stable id (via
 *       the leaderboard page) and a derived slug; negative Elo kept; the
 *       highest variant owns a shared slug; every row is counted
 *   4 — `reasoning` capability column (Intelligence Index / Omniscience /
 *       HLE Diamond blend, owner decision 2026-10-31); caches scraped before
 *       it carry no such value, so planning would rank on the fallback
 *   3 — capability profiles from the `initialModels` payload shape
 *       (commit 895a9c8)
 *   2 — labelKey write discipline, provenance extraction, variant-token
 *       veto, qwen3-8-27b builtin removal (Task-0 identity audit 2026-10-12)
 *   1 — original extraction (implicit for pre-version caches)
 */
export const SCRAPE_VERSION = 5;

/**
 * Whether the AA scrape must (re-)run for this cache. force bypasses all
 * gates; otherwise the scrape runs once per cache, and again whenever the
 * cache was scraped under a different SCRAPE_VERSION.
 */
export function needsGdpvalScrape(c: Cache, force = false): boolean {
  return force || !c.gdpval_scraped || c.scrape_version !== SCRAPE_VERSION;
}

/** Paren-stripped, dash-joined key of a display name ("GLM-5.2 (max)" -> "glm-52"). */
function labelKeyOf(displayName: string): string {
  return displayName
    .toLowerCase()
    .replace(/\s*\(.*?\)\s*/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9-]/g, '');
}

/**
 * Slug derived from a display name: drop the parenthetical, lower-case,
 * every non-alphanumeric run (the version dot included) becomes one dash.
 * Equals AA's slug on 130 of the 142 rows that can be checked
 * (docs/research/2026-12-21-aa-score-sources.md), so it is a WEAK identity:
 * callers write it fill-if-absent only.
 */
export function deriveSlug(displayName: string): string {
  return displayName
    .toLowerCase()
    .replace(/\s*\(.*?\)\s*/g, ' ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** One row of the AA leaderboard (Format B) as the page lists it. */
interface FormatBRow {
  id: string;
  displayName: string;
  elo: number;
  creator?: string | undefined;
  confidenceInterval?: string | undefined;
  releaseDate?: string | undefined;
}

/**
 * Every Format B row of the page, highest Elo first. The page is NOT sorted
 * (160 inversions on the 323 rows of 2026-12-21), so the "highest variant
 * owns a shared slug" rule sorts here instead of trusting the page order.
 * The Elo is signed: 27 small or old models score below zero.
 */
function readFormatBRows(normalized: string): FormatBRow[] {
  const rows: FormatBRow[] = [];
  const rowRe =
    /\{"id":"([^"]+)","displayName":"([^"]+)","creator":(\{[^}]+\}),"elo":(-?[0-9.]+),"confidenceInterval":(?:"([^"]*)")?(?:,"releaseDate":"([^"]*)")?/g;
  let m;
  while ((m = rowRe.exec(normalized))) {
    const elo = parseFloat(m[4]);
    if (!Number.isFinite(elo)) continue;
    rows.push({
      id: m[1],
      displayName: m[2],
      elo,
      creator: /"name":"([^"]+)"/.exec(m[3])?.[1],
      confidenceInterval: m[5],
      releaseDate: m[6],
    });
  }
  return rows.sort((a, b) => b.elo - a.elo);
}

/**
 * The slugs the page itself pairs with display names: {"slug":"glm-5-2",
 * "name":"GLM-5.2 (max)"}. Only 81 of the 323 rows have one.
 */
function readPagePairs(normalized: string): Map<string, string> {
  const pairs = new Map<string, string>();
  const slugRe = /"slug":"([^"]+)","name":"([^"]+)"/g;
  let m;
  while ((m = slugRe.exec(normalized))) pairs.set(m[2], m[1]);
  return pairs;
}

type JoinTier = 'page' | 'idMap' | 'derived';

/**
 * The join cascade for one row: the page's own pair by exact name, AA's
 * stable id through the leaderboard page's id -> slug map, the page's pair by
 * label key, and last a slug derived from the name. Null only when the name
 * has no alphanumeric character at all.
 */
function joinRow(
  row: FormatBRow,
  pairs: Map<string, string>,
  idSlug: Record<string, string>
): { slug: string; tier: JoinTier } | null {
  const exact = pairs.get(row.displayName);
  if (exact) return { slug: exact, tier: 'page' };
  if (Object.hasOwn(idSlug, row.id)) return { slug: idSlug[row.id], tier: 'idMap' };
  const labelKey = labelKeyOf(row.displayName);
  for (const [name, slug] of pairs) {
    if (labelKeyOf(name) === labelKey) return { slug, tier: 'page' };
  }
  const derived = deriveSlug(row.displayName);
  return derived ? { slug: derived, tier: 'derived' } : null;
}

/** How the rows of one scrape were joined (see formatJoinStats). */
export interface GdpvalJoinStats {
  rows: number;
  page: number;
  idMap: number;
  derived: number;
  /** Lower variants of a slug a higher row already owns, or a derived slug a real one holds. */
  shadowed: number;
  /** Rows no slug could be made for. */
  dropped: number;
}

/** The one log line of a scrape's join: nothing is dropped silently. */
export function formatJoinStats(s: GdpvalJoinStats): string {
  return `GDPval rows ${s.rows}: ${s.page} page, ${s.idMap} id-map, ${s.derived} derived, ${s.shadowed} shadowed (lower variants), ${s.dropped} dropped`;
}

/**
 * AA's id -> release slug records of the leaderboard page
 * (/leaderboards/models): {"id":"<uuid>","release":{"slug":"<slug>",...}}.
 * Fail-open: an unreadable payload yields {} and the join falls back to the
 * page's pairs and derived slugs.
 */
export function extractLeaderboardIdSlugs(html: string): Record<string, string> {
  const map: Record<string, string> = {};
  const re = /\{"id":"([0-9a-f-]{36})","release":\{"slug":"([^"]+)"/g;
  let m;
  const normalized = html.replace(/\\"/g, '"');
  while ((m = re.exec(normalized))) map[m[1]] = m[2];
  return map;
}

/**
 * Whether a ref already resolves to a score the groups can use. The Ollama
 * estimate is a FALLBACK for models without one; a negative AA row (a real
 * Elo below zero, kept so the model ranks last) does not count, because the
 * group filter (`gdpval > 0`) drops it and nothing else would score the
 * model.
 */
export function hasUsableGdpval(ref: string): boolean {
  return (metricsModule.lookupGdp(ref) ?? 0) > 0;
}

/**
 * AA's models leaderboard page, fetched ONCE per scan for two readers: the
 * id -> slug map of the GDPval join and the capability columns
 * (docs/plans/2026-12-21-capability-columns-from-models-page.md).
 *
 * The join falls back to page pairs and derived slugs when the map is empty;
 * `degraded` says that this was NOT intended (URL set, but the fetch failed or
 * the page carried no id records), so the scan neither stamps the scrape as
 * complete nor purges rows at once. `html` is the page with its escaped quotes
 * un-escaped, or null when the URL is unset or the fetch failed.
 */
async function fetchLeaderboardPage(
  url: string | undefined
): Promise<{ idSlug: Record<string, string>; degraded: boolean; html: string | null }> {
  if (!url) return { idSlug: {}, degraded: false, html: null }; // switched off on purpose
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const html = (await res.text()).replace(/\\"/g, '"');
    const idSlug = extractLeaderboardIdSlugs(html);
    if (Object.keys(idSlug).length === 0) {
      warnLog(
        '[scan] leaderboard page carried no id records (payload shape may have drifted); joining on page pairs and derived slugs'
      );
      return { idSlug, degraded: true, html };
    }
    return { idSlug, degraded: false, html };
  } catch (err) {
    warnLog(
      `[scan] leaderboard id map unavailable (${err instanceof Error ? err.message : String(err)}); joining on page pairs and derived slugs`
    );
    return { idSlug: {}, degraded: true, html: null };
  }
}

/**
 * Extract GDPval scores from Artificial Analysis HTML, plus how the
 * leaderboard rows were joined. Tries JSON data first (modern), falls back
 * to HTML table parsing. `idSlug` is the leaderboard page's id -> slug map;
 * without it the join still runs on page pairs and derived slugs.
 */
export function extractGdpvalRows(
  html: string,
  idSlug: Record<string, string> = {}
): {
  scores: Record<string, number>;
  stats: GdpvalJoinStats;
  unjoined: Record<string, UnjoinedGdpvalRow>;
} {
  const scores: Record<string, number> = {};
  const unjoined: Record<string, UnjoinedGdpvalRow> = {};
  const keepRaw = (row: FormatBRow, via: 'derived' | 'none', slug?: string): void => {
    unjoined[row.id] = {
      displayName: row.displayName,
      creator: row.creator,
      elo: row.elo,
      confidenceInterval: row.confidenceInterval,
      releaseDate: row.releaseDate,
      via,
      slug,
    };
  };
  const stats: GdpvalJoinStats = {
    rows: 0,
    page: 0,
    idMap: 0,
    derived: 0,
    shadowed: 0,
    dropped: 0,
  };

  // labelKey write discipline (Task-0 identity audit 2026-10-12): a
  // paren-stripped labelKey is a WEAK identity — for dot-less family names
  // ("GPT-6 Astra (low)" → gpt-6-astra) it EQUALS the bare slug of a
  // different row. The leaderboard is processed in descending Elo, so an
  // unconditional labelKey write put the LOWEST variant's score on the
  // family key (live cache: gpt-6-astra = low, claude-opus-55 = low,
  // mistral-large-4 = Preview lower bound). Rules:
  //   - SLUG writes are authoritative and unconditional (they overwrite
  //     any labelKey that claimed the key earlier),
  //   - labelKey writes only fill ABSENT keys and never overwrite a key
  //     any slug row owns (slugWritten),
  //   - within Format B (the authoritative full leaderboard, descending
  //     Elo) each labelKey is claimed at most once — the highest variant
  //     wins (bLabelWritten).
  const slugWritten = new Set<string>();
  const bLabelWritten = new Set<string>();

  // Stage 1 (Format A, 2025+): RSC payload uses {"label":"Model Name",
  // "gdpvalAaElo":[{"@type":"PropertyValue","name":"mid","value":N},...],
  // "detailsUrl":"/models/slug"}.  detailsUrl gives the slug directly.
  const entryRe =
    /\{"label":"([^"]+)","gdpvalAaElo":\[[^\]]*"name":"mid","value":([\d.]+)[^\]]*\],"detailsUrl":"\/models\/([^"]+)"\}/g;
  let em;
  while ((em = entryRe.exec(html))) {
    const label = em[1];
    const score = parseFloat(em[2]);
    const slug = em[3];
    scores[slug] = score;
    slugWritten.add(slug);
    const labelKey = label
      .toLowerCase()
      .replace(/\s*\(.*?\)\s*/g, '')
      .trim()
      .replace(/\s+/g, '-')
      .replace(/[^a-z0-9-]/g, '');
    if (
      labelKey &&
      labelKey !== slug &&
      !slugWritten.has(labelKey) &&
      scores[labelKey] === undefined
    )
      scores[labelKey] = score;
  }

  // Stage 2 (Format B): AA also embeds the full leaderboard as
  // {"id":"...","displayName":"Model Name","creator":{...},"elo":N,...}.
  // No detailsUrl here, so each row is joined by joinRow (page pair, AA id,
  // derived slug). The HTML embeds JSON with HTML-escaped quotes (" -> \"),
  // so we normalise to plain JSON before parsing.
  const normalized = html.replace(/\\"/g, '"');
  const pairs = readPagePairs(normalized);
  const claimed = new Set<string>(); // slugs a real (page / id) row owns
  const derivedClaimed = new Set<string>(); // slugs only a derived name claims
  for (const row of readFormatBRows(normalized)) {
    stats.rows++;
    const joined = joinRow(row, pairs, idSlug);
    if (!joined) {
      stats.dropped++;
      keepRaw(row, 'none');
      continue;
    }
    const { slug, tier } = joined;
    if (tier === 'derived') {
      // A derived slug is a name, not an identifier: it only fills a gap.
      keepRaw(row, 'derived', slug);
      if (claimed.has(slug) || derivedClaimed.has(slug) || scores[slug] !== undefined) {
        stats.shadowed++;
        continue;
      }
      scores[slug] = row.elo;
      derivedClaimed.add(slug);
      // claimed like a written label key: a lower variant's label key
      // (same family name) must not overwrite the higher row's score
      bLabelWritten.add(slug);
      stats.derived++;
      continue;
    }
    // Rows arrive highest Elo first: the first real row of a slug owns it.
    if (claimed.has(slug)) {
      stats.shadowed++;
      continue;
    }
    if (derivedClaimed.delete(slug)) stats.derived--; // a real slug beats a derived one
    claimed.add(slug);
    scores[slug] = row.elo; // Format B is authoritative for the full leaderboard
    slugWritten.add(slug);
    stats[tier]++;
    const labelKey = labelKeyOf(row.displayName);
    // B may refresh a key Format A's labelKey filled (B is authoritative),
    // but never a slug-owned key and never twice (highest variant first).
    if (
      labelKey &&
      labelKey !== slug &&
      !slugWritten.has(labelKey) &&
      !bLabelWritten.has(labelKey)
    ) {
      scores[labelKey] = row.elo;
      bLabelWritten.add(labelKey);
    }
  }

  // Legacy: window.__MODELS_DATA__ = {...} (pre-2025 AA structure)
  const scriptJsonMatch = html.match(/window\.__MODELS_DATA__\s*=\s*({[\s\S]*?});/);
  if (scriptJsonMatch) {
    try {
      const modelsData = JSON.parse(scriptJsonMatch[1]) as Record<string, unknown>;
      for (const [slug, model] of Object.entries(modelsData)) {
        const m = model as { gdpval?: number; shortName?: string; name?: string };
        if (m.gdpval !== undefined) {
          scores[slug] = m.gdpval;
          slugWritten.add(slug);
          if (m.shortName && scores[m.shortName] === undefined) scores[m.shortName] = m.gdpval;
          if (m.name) {
            const nameKey = m.name
              .toLowerCase()
              .replace(/\s+/g, '-')
              .replace(/[^a-z0-9-]/g, '');
            scores[nameKey] ??= m.gdpval;
          }
        }
      }
      if (Object.keys(scores).length > 0) return { scores, stats, unjoined };
    } catch {
      /* legacy structure absent or malformed: fall through to the next source */
    }
  }

  return { scores, stats, unjoined };
}

/** Extract GDPval scores (see extractGdpvalRows for the join and its counts). */
export function extractGdpvalScores(
  html: string,
  idSlug: Record<string, string> = {}
): Record<string, number> {
  return extractGdpvalRows(html, idSlug).scores;
}

/**
 * Extract per-slug PROVENANCE (creator + raw displayName) from the same
 * Artificial Analysis payload the score parser reads. Task-0 identity
 * audit (2026-10-12): the scraper discarded AA's creator field, so score
 * rows could not be attributed to a vendor offline — the apodex-1.1-mini
 * (inherited parent score) and qwen3-8-27b (stale curated estimate)
 * defects were only findable by name archaeology. Provenance never gates
 * routing; it exists so identity audits can check that a score belongs to
 * the model it claims.
 *
 * Source: Format B leaderboard rows carry creator inline directly after
 * displayName (no nested objects in between, so a bounded regex is safe),
 * joined to slugs via the same displayName→slug table the score pipeline
 * uses. Keyed by SLUG (the authoritative spelling); fill-if-absent —
 * rows are processed in descending Elo and re-encounters of a slug carry
 * the same model's data anyway. Fail-closed: unrecognized payloads yield
 * {}.
 */
export function extractGdpvalProvenance(
  html: string,
  idSlug: Record<string, string> = {}
): Record<string, { creator?: string; displayName?: string }> {
  const provenance: Record<string, { creator?: string; displayName?: string }> = {};

  // The HTML embeds JSON with HTML-escaped quotes (\" → "), same as the
  // score extraction.
  const normalized = html.replace(/\\"/g, '"');

  // The same join cascade as the score pipeline (joinRow), so a score and
  // its provenance always sit under the same key.
  const pairs = readPagePairs(normalized);

  // Format B: {"id":"...","displayName":"...","creator":{...},"elo":N,...}
  // creator.name is OPTIONAL (Sourcery PR #66 round: a row without a named
  // creator still gets its displayName stored — audits see partial
  // provenance rather than none).
  const provRe =
    /\{"id":"([^"]+)","displayName":"([^"]+)","creator":(\{[^}]*\}),"elo":(-?[0-9.]+)/g;
  const rows: Array<FormatBRow & { creator: string | undefined }> = [];
  let em;
  while ((em = provRe.exec(normalized))) {
    const nameMatch = /"name":"([^"]+)"/.exec(em[3]);
    rows.push({
      id: em[1],
      displayName: em[2],
      elo: parseFloat(em[4]),
      creator: nameMatch ? nameMatch[1] : undefined,
    });
  }
  // Highest Elo first: the first real row of a slug owns it, as for scores.
  rows.sort((x, y) => y.elo - x.elo);

  const claimed = new Set<string>(); // slugs a real (page / id) row owns
  for (const row of rows) {
    const joined = joinRow(row, pairs, idSlug);
    if (!joined) continue;
    const { slug, tier } = joined;
    const record =
      row.creator !== undefined
        ? { creator: row.creator, displayName: row.displayName }
        : { displayName: row.displayName };
    if (tier === 'derived') {
      // A derived slug only fills a gap, as for scores.
      if (!claimed.has(slug) && provenance[slug] === undefined) provenance[slug] = record;
      continue;
    }
    if (claimed.has(slug)) continue;
    claimed.add(slug);
    // The slug IS this row: it reclaims a key an earlier labelKey (or a
    // derived slug) filled, as the score pipeline's slugWritten set does.
    provenance[slug] = record;
    // Also cover the dot-less labelKey twin (Sourcery PR #66 round): the
    // score pipeline serves refs that resolve to the labelKey spelling
    // (claude-opus-55), so provenance must exist under it too.
    // Fill-if-absent over highest-first rows keeps the labelKey pointing at
    // the HIGHEST variant — the same row whose score the labelKey carries
    // under the fixed labelKey write discipline.
    const labelKey = labelKeyOf(row.displayName);
    if (labelKey && labelKey !== slug && provenance[labelKey] === undefined) {
      provenance[labelKey] = record;
    }
  }

  return provenance;
}

/**
 * Extract per-model capability profiles from the SAME Artificial Analysis
 * payload the gdpval parser reads (ADR-0023 round 2, plan
 * docs/plans/2026-10-04-aa-multi-benchmark-sourcing.md — the payload
 * carries every benchmark column per model; the legacy parser keeps one
 * field and discards the rest).
 *
 * Columns extracted:
 *   briefcase — AA-Briefcase Elo (agentic knowledge work; Elo scale, used
 *               as-is — the natural planning score)
 *   coding    — 3000 * max(scicode, terminalBench40). The raw columns are
 *               0–1 percentages; the monotonic blend only feeds
 *               intra-group ordering (floors/caps stay on GDPval), so the
 *               absolute calibration never meets a gate.
 *
 * Chunk-parse: each leaderboard entry ("{"id":"…","displayName":"…",
 * "creator":{…}" up to the next entry start) is processed in isolation so
 * fields are never paired ACROSS entries — an entry with scicode but no
 * briefcaseElo keeps its coding score and gets no briefcase. Entries with
 * no capability fields produce no profile. Fail-closed: an unrecognized
 * payload yields {} (callers fall back to gdpval).
 *
 * EXPORTED at module level (unlike the closure-bound extractGdpvalScores,
 * which is mirrored in test/aa-gdpval-scrape.test.ts and can drift) — the
 * tests import this real implementation.
 *
 * Two payload stages (the page ships both shapes depending on route/era):
 *   - legacy: displayName-keyed leaderboard chunks (id/displayName/creator),
 *     slug resolved via the displayName→slug table,
 *   - 2026-10-13+: `initialModels` records that carry their own slug
 *     (id/slug/name/creator — the capability columns moved here; the
 *     legacy stage matches nothing on the live page).
 * Provider/creator objects share the {"id","slug","name"} prefix with model
 * records and are excluded by the field that follows "name".
 */
export function extractCapabilityProfiles(html: string): NonNullable<Cache['capability_profiles']> {
  const profiles: NonNullable<Cache['capability_profiles']> = {};

  // displayName → slug table from the same RSC payload (identical to the
  // legacy Format-B mapping, which is proven against the live page).
  const slugByDisplayName = new Map<string, string>();
  const slugRe = /"slug":"([^"]+)","name":"([^"]+)"/g;
  let s: RegExpExecArray | null;
  while ((s = slugRe.exec(html))) slugByDisplayName.set(s[2], s[1]);

  const labelKeyOf = (dn: string): string =>
    dn
      .toLowerCase()
      .replace(/\s*\(.*?\)\s*/g, '')
      .trim()
      .replace(/\s+/g, '-')
      .replace(/[^a-z0-9-]/g, '');

  // One chunk per entry: displayName + everything after creator{} up to the
  // next entry start (or end of payload).
  const entryRe =
    /\{"id":"[^"]+","displayName":"([^"]+)","creator":\{[^}]+\}([\s\S]*?)(?=\{"id":"[^"]+","displayName":|$)/g;
  let em: RegExpExecArray | null;
  while ((em = entryRe.exec(html))) {
    const displayName = em[1];
    const slug = slugByDisplayName.get(displayName) ?? labelKeyOf(displayName);
    if (!slug) continue;
    const chunk = em[2];

    const profile: { gdpval?: number; briefcase?: number; coding?: number } = {};

    const bc = /"briefcaseElo":([0-9.]+)/.exec(chunk);
    if (bc) {
      const briefcase = parseFloat(bc[1]);
      if (Number.isFinite(briefcase)) profile.briefcase = briefcase;
    }

    const pct = (field: string): number | null => {
      const m = new RegExp(`"${field}":(null|[0-9.]+)`).exec(chunk);
      if (!m || m[1] === 'null') return null;
      const v = parseFloat(m[1]);
      return Number.isFinite(v) ? v : null;
    };
    const scicode = pct('scicode');
    const terminalBench40 = pct('terminalBench40');
    if (scicode !== null || terminalBench40 !== null) {
      const best = Math.max(scicode ?? 0, terminalBench40 ?? 0);
      // Round to 2 decimals — 3000 * 0.55 is 1650.0000000000002 in IEEE754;
      // determinism matters because these values cross process boundaries
      // (cache JSON) and are compared in tests.
      if (best > 0) profile.coding = Math.round(3000 * best * 100) / 100;
    }

    if (Object.keys(profile).length) profiles[slug] = profile;
  }

  // Stage 2 (2026-10-13 shape): the live page moved the capability columns
  // out of the displayName-keyed leaderboard into an `initialModels` array
  // whose records carry their own slug — better identity than the legacy
  // displayName table. The old entryRe matches nothing on the live
  // page (0 profiles, scan log 'AA payload shape may have drifted'), so this
  // stage is the one that matters; the legacy stage above stays for older
  // payload variants. Stage 2 writes last, so its values win on conflicts.
  //
  // Record heads vs nested creator/provider objects (both share the
  // {"id","slug","name"} prefix): providers/creators continue with
  // "color" after "name" — they are NOT record heads and are absorbed
  // harmlessly (no capability fields there). ANY OTHER field after "name" —
  // including identifiers this code does not know yet — IS a record head
  // and bounds the chunk: a future AA field must not let one record's
  // capabilities leak into the PREVIOUS record's chunk (silent score
  // misattribution, Sourcery PR #69; missing data → gdpval fallback beats
  // wrong data). Chunks therefore never run past a model-shaped record.
  const modelRecRe = new RegExp(
    String.raw`\{"id":"[0-9a-f-]{36}","slug":"([^"]+)","name":"[^"]+","(?!color")([a-zA-Z]+)"([\s\S]*?)` +
      String.raw`(?=\{"id":"[0-9a-f-]{36}","slug":"[^"]+","name":"[^"]+","(?!color")[a-zA-Z]+"|$)`,
    'g'
  );
  let mr: RegExpExecArray | null;
  while ((mr = modelRecRe.exec(html))) {
    const slug = mr[1];
    const chunk = mr[3];
    const profile: { briefcase?: number; coding?: number; reasoning?: number } = {};

    const bc = /"briefcaseElo":([0-9.]+)/.exec(chunk);
    if (bc) {
      const briefcase = parseFloat(bc[1]);
      if (Number.isFinite(briefcase)) profile.briefcase = briefcase;
    }

    const pct = (field: string): number | null => {
      const m = new RegExp(`"${field}":(null|-?[0-9.]+)`).exec(chunk);
      if (!m || m[1] === 'null') return null;
      const v = parseFloat(m[1]);
      return Number.isFinite(v) ? v : null;
    };

    // reasoning = equal thirds of the AA Intelligence Index (0-100), the
    // Omniscience index (accuracy net of hallucination, can be negative) and
    // HLE Diamond (0-1, scaled to 0-100) — owner decision 2026-10-31. All
    // three or nothing: a partial mean would put a model on the column with
    // evidence the others were measured on (missing data beats wrong data,
    // Sourcery PR #69). Each field occurs once per record in the live payload
    // (checked on the 2026-10-31 scrape, 27/27 records). Rounded to two
    // decimals like the coding blend — the value crosses the cache JSON
    // boundary and is compared in tests.
    const intelligence = pct('intelligenceIndex');
    const omniscience = pct('omniscience');
    const hleDiamond = pct('hleDiamond');
    if (intelligence !== null && omniscience !== null && hleDiamond !== null) {
      profile.reasoning =
        Math.round(((intelligence + omniscience + 100 * hleDiamond) / 3) * 100) / 100;
    }

    const scicode = pct('scicode');
    const terminalBench40 = pct('terminalBench40');
    if (scicode !== null || terminalBench40 !== null) {
      const best = Math.max(scicode ?? 0, terminalBench40 ?? 0);
      // A measured 0 is DATA, not absence (Sourcery PR #69): coding 0 ranks
      // the model last on the column; dropping it would silently fall back
      // to the gdpval proxy and rank a 0% bench model ABOVE measured peers.
      // Same 2-decimal rounding as the legacy stage — determinism across
      // process boundaries (cache JSON, tests).
      profile.coding = Math.round(3000 * best * 100) / 100;
    }

    // Per-field merge over the legacy profile (Sourcery PR #69): Stage 2's
    // identity (own slug) wins per field, but fields the Stage-2 record does
    // not carry survive from the legacy stage — both read the SAME payload,
    // so a merge can never retain fields the current payload dropped.
    if (Object.keys(profile).length) {
      profiles[slug] = { ...profiles[slug], ...profile };
    }
  }
  return profiles;
}

export interface ScanRunner {
  populateLlmMatches: (allModelRefs: string[]) => Promise<void>;
  scan: (force?: boolean) => Promise<void>;
}

/**
 * The probe's `completeSimple` seam into pi's private ModelRuntime.
 *
 * Pi 1.5.2's `completeSimple` is a METHOD: `completeSimple(model, ctx, opts) {
 * return this.streamSimple(model, ctx, opts).result() }`. Detaching it (`const
 * fn = runtime.completeSimple`) loses the receiver, so `this` is undefined and
 * the call throws "Cannot read properties of undefined (reading
 * 'streamSimple')".
 *
 * That is exactly what happened (2026-11-17): every provider-configured
 * candidate failed the scan-time probe with that TypeError, which the probe
 * then recorded as a model failure — 22 blocklist entries and 15 unhealthy
 * OpenRouter models upstream. The returned closure re-attaches the receiver.
 *
 * Returns undefined when the host exposes neither the runtime nor the method,
 * so a host interop mismatch stays inert instead of throwing (the contract
 * test/orchestrator-hint-wiring.test.ts pins for the stream path).
 */
export function probeCompleteSimple(
  registry: unknown
):
  | ((
      model: Model<Api>,
      ctx: Context,
      options?: ModelsSimpleStreamOptions
    ) => Promise<AssistantMessage> | undefined)
  | undefined {
  // Reach-through to the facade's private ModelRuntime (verified against pi
  // 1.5.2): completeSimple is not on the public facade, only on the runtime —
  // the same documented seam src/stream-orchestrator.ts uses.
  const runtime = (
    registry as {
      runtime?: {
        completeSimple?: (
          model: Model<Api>,
          ctx: Context,
          options?: ModelsSimpleStreamOptions
        ) => Promise<AssistantMessage>;
      };
    } | null
  )?.runtime;
  if (typeof runtime?.completeSimple !== 'function') return undefined;
  return (model, ctx, options) => runtime.completeSimple?.(model, ctx, options);
}

/** A copy of `rows` without the given keys. */
function withoutKeys<T>(rows: Record<string, T> | undefined, drop: Set<string>): Record<string, T> {
  return Object.fromEntries(Object.entries(rows ?? {}).filter(([k]) => !drop.has(k)));
}

export function createScanRunner(rt: ScanRunnerDeps): ScanRunner {
  // ── Helpers ────────────────────────────────────────────────────────────

  async function populateLlmMatches(allModelRefs: string[]): Promise<void> {
    metricsModule.setLlmMatches({});
    const gdpval = metricsModule.getGdpval();
    if (!allModelRefs.length || Object.keys(gdpval).length === 0) return;

    // Only ask the LLM about models the first two tiers can't resolve.
    const unscored = allModelRefs.filter((ref) => metricsModule.lookupGdp(ref) === null);
    if (!unscored.length) return;

    // Serve from cache first (avoid repeat LLM calls for the same models).
    // BUT validate cached matches with isPlausibleMatch — old cached entries
    // from a weaker model may contain cross-family
    // hallucinations that must not be trusted.
    const cachedMatches = rt.cache.model_score_cache ?? {};
    const cachedHits: Record<string, string> = {};
    const stillUnscored: string[] = [];
    for (const ref of unscored) {
      const cached = cachedMatches[ref];
      if (cached && typeof cached === 'string' && isPlausibleMatch(ref, cached)) {
        cachedHits[ref] = cached;
      } else {
        // Cached match is implausible (or missing) → re-match.
        stillUnscored.push(ref);
      }
    }
    if (cachedHits) metricsModule.setLlmMatches(cachedHits);
    if (!stillUnscored.length) return;

    // Build the gdpval candidate list (slug + label + score) for the prompt.
    const gdpvalEntries: GdpvalEntry[] = Object.entries(gdpval).map(([slug, score]) => ({
      slug,
      label: slugToLabel(slug),
      score,
    }));

    // LLM caller: provider-agnostic local, else free OpenRouter cloud.
    // API keys come from Pi (ADR-0022): getApiKeyForProvider via sessionCtx.
    const deps: LocalLlmDeps = {
      providers: PROVIDER_MAP,
      cache: rt.cache,
      cfg: rt.cfg,
      resolveApiKey: async (provider: string) =>
        (await rt.sessionCtx?.modelRegistry.getApiKeyForProvider(provider).catch(() => null)) ??
        null,
      timeoutMs: 90_000, // large models need time; if the local model is too
      // slow it fails and the cloud chain (free OpenRouter) fires.
    };
    const callLlm = (prompt: string): Promise<string> => callLocalLlm(prompt, deps);

    try {
      const result = await matchModelsWithLLMBatched({
        modelIds: stillUnscored,
        gdpvalEntries,
        callLlm,
        batchSize: 40,
      });

      // Merge cached plausible hits + fresh matches, persist.
      // (cachedMatches may contain implausible entries from a weaker model —
      // only persist the plausible cachedHits + fresh result.matches.)
      const merged = { ...cachedHits, ...result.matches };
      rt.cache.model_score_cache = merged;
      rt.cacheManager.saveCache(rt.cache);
      metricsModule.setLlmMatches(merged);

      // Distinguish "LLM call failed" (error) from "LLM answered but no matches".
      if (result.error) {
        routerLog(
          `[router] LLM matcher call failed (${result.error}); ${stillUnscored.length} model(s) remain unscored. Check that a local Ollama model or a free OpenRouter model is available.`
        );
      } else if (result.matches && Object.keys(result.matches).length) {
        routerLog(
          `[router] LLM matcher resolved ${Object.keys(result.matches).length} model(s) to gdpval slugs`
        );
        if (result.unmatched.length) {
          routerLog(
            `[router] LLM matcher could not match ${result.unmatched.length} model(s): ${result.unmatched.slice(0, 20).join(', ')}${result.unmatched.length > 20 ? ' ...' : ''}`
          );
        }
      } else if (result.unmatched.length) {
        routerLog(
          `[router] LLM matcher returned no matches; ${result.unmatched.length} model(s) remain unscored`
        );
      }
    } catch (err) {
      // Fail-open: keep whatever cached hits we had; log the gap.
      routerLog(
        `[router] LLM matcher unavailable (${err instanceof Error ? err.message : textOf(err)}); ${stillUnscored.length} model(s) remain unscored`
      );
    }
  }

  /** Best-effort human-readable label for a gdpval slug (slug → Title Case). */
  function slugToLabel(slug: string): string {
    return slug.replace(/[-_]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  }

  // fmt/fmtTime: delegate to utils.ts, the single implementation.

  // ── Scan (GDPval forever, models 24hr) ─────────────────────────────────

  async function fetchJson(
    url: string,
    opts?: { headers?: Record<string, string>; timeoutMs?: number; method?: string; body?: string }
  ): Promise<unknown> {
    const init: RequestInit = {
      method: opts?.method ?? 'GET',
      headers: { 'User-Agent': 'pi-model-dynamic-router/1.0', ...opts?.headers },
      signal: AbortSignal.timeout(opts?.timeoutMs ?? 20_000),
    };
    if (opts?.body !== undefined) init.body = opts.body;
    const res = await fetch(url, init);
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    return res.json();
  }

  /**
   * Applies one AA scrape to the score stores as a diff
   * (docs/plans/2026-12-21-score-store-retention.md): added/changed rows
   * apply, missing rows are kept until they age out, a shrunken store is
   * partial and drops nothing. Saves one rollback copy of the previous
   * stores first when the scrape changes or drops rows, and persists the
   * diff summary for /router status. Stores the scrape did not deliver at
   * all stay untouched (an empty extraction is a no-op, as before).
   */
  function applyScoreScrape(
    scraped: Partial<Record<ScoreStoreName, Record<string, unknown>>>,
    policy: ScoreRetentionPolicy
  ): {
    anyPartial: boolean;
  } {
    const now = new Date();
    // Ollama estimates are regenerated by every model scan and are not AA rows:
    // they leave the stored set here instead of aging next to real rows, where
    // an aged estimate can shadow a real AA row (Task-0 audit 2026-10-12).
    const estimated = new Set(rt.cache.gdpval_estimated ?? []);
    const stores = rt.cache as Record<ScoreStoreName, Record<string, unknown> | undefined>;
    const results = SCORE_STORES.flatMap((name) => {
      const rows = scraped[name];
      if (!rows) return [];
      return [
        {
          name,
          result: applyScrape(
            name === 'gdpval_scores' ? withoutKeys(stores[name], estimated) : stores[name],
            rows,
            rt.cache.score_last_seen?.[name],
            now,
            policy
          ),
        },
      ];
    });
    if (results.length === 0) return { anyPartial: false };

    if (results.some(({ result: r }) => r.summary.changed > 0 || r.summary.dropped > 0)) {
      try {
        rt.cacheManager.saveScoreRollback({
          at: now.toISOString(),
          stores: Object.fromEntries(SCORE_STORES.map((name) => [name, stores[name] ?? {}])),
        });
      } catch (err) {
        // The copy is a convenience; it must never block the scrape.
        warnLog(
          `[scan] Could not save the score rollback copy (${err instanceof Error ? err.message : textOf(err)})`
        );
      }
    }

    const summary: ScrapeSummary = { at: now.toISOString(), stores: {} };
    const lastSeen = { ...(rt.cache.score_last_seen ?? {}) };
    for (const { name, result } of results) {
      (stores as Record<ScoreStoreName, unknown>)[name] = result.next;
      lastSeen[name] = result.lastSeen;
      summary.stores[name] = result.summary;
      const s = result.summary;
      // The raw store follows the JOIN, not the payload: it shrinks when the
      // join improves, which is no sign of a drifted payload.
      if (s.partial && name !== 'gdpval_unjoined') {
        warnLog(
          `[scan] AA payload shrank for ${name}: ${s.stored} stored -> ${s.scraped} scraped; kept the stored rows`
        );
      }
    }
    rt.cache.score_last_seen = lastSeen;
    if (scraped.gdpval_scores) rt.cache.gdpval_estimated = [];
    rt.cache.score_scrape_last = summary;
    routerLog(`[scan] ${formatScrapeSummary(summary)}`);
    // The raw store follows the JOIN, not the payload: it shrinks when rows
    // join better, which is no sign of a truncated payload.
    return {
      anyPartial: results.some(
        ({ name, result: r }) => name !== 'gdpval_unjoined' && r.summary.partial
      ),
    };
  }

  /**
   * Discovers all available models across providers and scrapes GDPval scores.
   *
   * RESPONSIBILITY: populate `cache.available_models` (the router's own
   * model discovery, separate from Pi's ~/.pi/agent/models.json) and
   * `cache.gdpval_scores` (scraped from Artificial Analysis + builtin
   * overrides + Ollama GDPval heuristics). Runs on session_start and on
   * `/router scan`. Result feeds generateDynamicConfig (which writes the
   * dynamic group config). ADR-0021: the router no longer registers
   * scan-discovered models with Pi — Pi's registry is the single source of
   * truth for the cloud inventory; scan data only enriches refs Pi already
   * resolves (plus the local Ollama/LM Studio inventory).
   *
   * (ADR-0022 removed the per-provider catalog scan and its model filter;
   *   cloud model inventory comes from Pi's catalog.)
   *
   * LOCAL CAPABILITIES: for Ollama, /api/show is fetched per model (parallel,
   *   bounded) to get `model_info.*.context_length` + the capabilities array —
   *   setup-independent (no hardcoded table, no dependency on any specific
   *   Ollama extension). Results land in cache.available_models[].capabilities
   *   (see AvailableModel/ModelCapabilities types) and flow through to the
   *   LOCAL registration in registerGroupModels (Ollama only, kept per
   *   ADR-0021: Pi has no live local-discovery mechanism; LM Studio was
   *   never registered), which registers with the real values instead of
   *   the old hardcoded blanket.
   *
   * INPUT CONTRACT: `force` bypasses the GDPval-scrape and model-TTL gates.
   * Without force, GDPval is scraped once (cache.gdpval_scraped flag) and
   * models are re-scanned only if older than MODELS_TTL or a configured
   * provider has keys but zero cached models.
   *
   * OUTPUT CONTRACT: side-effect only — mutates cache (gdpval_scores,
   * available_models, openrouter_pricing, models_cached timestamp). Returns
   * nothing. Then calls generateDynamicConfig(force) to regenerate the
   * dynamic group config from the fresh scan.
   *
   * SIDE EFFECTS: network I/O (fetches GDPval page + each provider's
   * /v1/models + Ollama /api/tags AND /api/show per model). Mutates cache.
   * Triggers generateDynamicConfig (which writes router-config.dynamic.json).
   *
   * INVARIANTS:
   *   - Re-entrant guard: if `scanning` is already true, returns immediately
   *     (prevents overlapping scans from a rapid `/router scan` +
   *     session_start race).
   *   - Per-provider failures are swallowed (the `catch {}` blocks) — a
   *     provider whose /v1/models is down doesn't block the others.
   *   - OpenRouter free models (pricing.prompt === '0') are included; paid
   *     OpenRouter models are NOT pushed to available_models (only their
   *     pricing is recorded) — the router only uses OpenRouter's free tier.
   */
  async function scan(force = false): Promise<void> {
    if (rt.scanning) return;
    rt.scanning = true;
    try {
      if (needsGdpvalScrape(rt.cache, force)) {
        try {
          const res = await fetch(rt.GDPVAL_URL, {
            headers: { 'User-Agent': 'Mozilla/5.0' },
            signal: AbortSignal.timeout(30_000),
          });
          const html = await res.text().then((h) => h.replace(/\\"/g, '"'));
          // One more request per scan: AA's leaderboard page maps the stable
          // row id to its release slug (docs/plans/2026-12-21-gdpval-
          // identity-join.md) and carries the capability columns. Fail-open
          // — without the map the join still runs on the page's pairs and
          // derived slugs.
          const {
            idSlug,
            degraded: idMapDegraded,
            html: modelsPageHtml,
          } = await fetchLeaderboardPage(rt.LEADERBOARD_MODELS_URL);
          const { scores, stats: joinStats, unjoined } = extractGdpvalRows(html, idSlug);
          routerLog(`[scan] ${formatJoinStats(joinStats)}`);

          // ADR-0023 round 2: the per-benchmark capability columns for
          // task-type-aware group scoring (Group.score_by). Since 2026-12-21
          // they come from the models page (the GDPval page lost the
          // fields), per effort variant, built by buildCapabilityProfiles.
          // Additive merge: a failed/partial extraction keeps whatever the
          // cache already had; the profiles never gate anything on their
          // own (missing column = gdpval fallback). No new fetch, no new TTL
          // — the existing gdpval_scraped flag covers this fetch.
          // All three stores are applied as a DIFF against what is stored
          // (applyScoreScrape below, docs/plans/2026-12-21-score-store-
          // retention.md): rows the scrape lacks are kept until they age
          // out, and a shrunken payload drops nothing.
          const scraped: Partial<Record<ScoreStoreName, Record<string, unknown>>> = {};
          let capabilityScrapeFresh = false;
          try {
            const profiles =
              modelsPageHtml === null
                ? {}
                : buildCapabilityProfiles(
                    extractModelsPageRecords(modelsPageHtml),
                    extractEvaluationCatalog(modelsPageHtml)
                  );
            if (Object.keys(profiles).length) {
              scraped.capability_profiles = profiles;
              // Fresh only when the reasoning column arrived: profiles that
              // carry briefcase/coding alone would stamp SCRAPE_VERSION and
              // pin a cache without reasoning values for the whole TTL
              // (planning's gates would stand down). Unstamped, the next
              // scan retries (Sourcery PR #80 round).
              capabilityScrapeFresh = Object.values(profiles).some(
                (p) => typeof p.reasoning === 'number'
              );
              if (!capabilityScrapeFresh) {
                routerLog(
                  '[scan] Capability profiles carry no reasoning blend - scrape stays unstamped and retries on the next scan'
                );
              }
            } else {
              routerLog(
                '[scan] No capability profiles extracted - check the models page (leaderboard_models_url): unset, unreachable or its payload shape may have drifted'
              );
            }
          } catch {
            // Fail-closed: profile extraction must never break the gdpval
            // scrape — routing falls back to gdpval ordering.
          }

          // Task-0 identity audit (2026-10-12): persist the scrape's
          // provenance (creator + displayName per slug) so identity audits
          // can attribute score rows to vendors offline. Same lifecycle as
          // capability_profiles; never gates routing.
          try {
            const provenance = extractGdpvalProvenance(html, idSlug);
            if (Object.keys(provenance).length) {
              scraped.gdpval_provenance = provenance;
            } else {
              routerLog(
                '[scan] No gdpval provenance extracted - AA payload shape may have drifted'
              );
            }
          } catch {
            // Fail-closed: provenance extraction must never break the
            // gdpval scrape either.
          }

          if (Object.keys(scores).length) scraped.gdpval_scores = scores;
          if (Object.keys(unjoined).length) scraped.gdpval_unjoined = unjoined;
          // The first scrape under a new SCRAPE_VERSION comes from a FIXED
          // extractor: rows it no longer emits go at once (junk keys, wrong
          // variants); a cache that was never stamped keeps the aging.
          // A degraded id map (fetch failed, page drifted) is the weaker join:
          // it must not purge rows stored under real id-map slugs either.
          const versionBump =
            !idMapDegraded &&
            rt.cache.scrape_version !== undefined &&
            rt.cache.scrape_version !== SCRAPE_VERSION;
          const { anyPartial } = applyScoreScrape(
            scraped,
            versionBump ? VERSION_BUMP_RETENTION : DEFAULT_SCORE_RETENTION
          );
          if (scraped.gdpval_scores) {
            metricsModule.setGdpval(rt.cache.gdpval_scores ?? {});
            rt.cache.gdpval_scraped = true;
            // Stamp the version only when the capability extraction produced
            // profiles (Sourcery PR #69): scores parsing while capabilities
            // come back empty must not pin empty capability data for the
            // cache TTL — unstamped, needsGdpvalScrape retries the whole
            // scrape on the next scan instead. A partial store (the payload
            // shrank) and a degraded id map stay unstamped for the same
            // reason: the next scan retries the full join.
            if (capabilityScrapeFresh && !anyPartial && !idMapDegraded) {
              rt.cache.scrape_version = SCRAPE_VERSION;
            }
          } else {
            routerLog('[scan] No GDPval scores extracted - table regex may be outdated');
          }
          // Mirror the applied stores (and re-merge gdpval_builtin over the
          // scores) into the metrics module the routing reads.
          if (Object.keys(scraped).length) metricsModule.setCache(rt.cache);
        } catch (err) {
          /* scrape failed, use builtins */
          warnLog(
            `[scan] GDPval scrape failed (${err instanceof Error ? err.message : textOf(err)}); using builtins only`
          );
        }
      }
      const age = rt.cache.models_cached
        ? Date.now() - new Date(rt.cache.models_cached).getTime()
        : Infinity;
      if (force || age > rt.MODELS_TTL) {
        const models: Cache['available_models'] = [];
        // OpenRouter's public pricing catalog (no credentials involved,
        // ADR-0022): free-tier model ids for the cache + per-model pricing
        // for cost sorting.
        {
          try {
            const d = (await fetchJson('https://openrouter.ai/api/v1/models', {
              timeoutMs: 25_000,
            })) as {
              data?: Array<{ id: string; pricing?: { prompt?: string; completion?: string } }>;
            };
            const pricing: Record<string, { input: number; output: number }> =
              rt.cache.openrouter_pricing ?? {};
            for (const m of d.data ?? []) {
              const caps = extractCapabilities('openrouter', m);
              if (String(m.pricing?.prompt ?? '1') === '0')
                models.push({
                  id: m.id,
                  provider: 'openrouter',
                  cost_per_m: 0,
                  ...(caps ? { capabilities: caps } : {}),
                });
              const inp = parseFloat(m.pricing?.prompt ?? '0') * 1_000_000;
              const out = parseFloat(m.pricing?.completion ?? '0') * 1_000_000;
              if (inp >= 0 && out >= 0) {
                const ref = `openrouter/${m.id}`;
                pricing[ref] = { input: inp, output: out };
                if (m.id.includes('/') && inp > 0) {
                  if (!pricing[m.id] || inp < pricing[m.id].input)
                    pricing[m.id] = { input: inp, output: out };
                }
              }
            }
            rt.cache.openrouter_pricing = pricing;
          } catch {
            /* public catalog unreachable: keep the cached pricing */
          }
        }
        try {
          const d = (await fetchJson('http://localhost:11434/api/tags', {
            timeoutMs: 5_000,
          })) as { models?: Array<{ name?: unknown }> };
          const ollamaModelNames = (d.models ?? [])
            .map((m) => m.name)
            .filter((id): id is string => typeof id === 'string' && id.length > 0);
          // Estimate GDPval for Ollama models as SLUG → score (compatible with
          // cache.gdpval_scores, which the lookup pipeline consumes as slug
          // keys — NOT raw "ollama/<id>" refs). These are FALLBACK scores only;
          // explicit model-map.yaml + gdpval_builtin entries take precedence
          // (setCache merges builtins on top of scraped/estimated scores).
          // hasScore guard (Task-0 audit 2026-10-12): a model that already
          // resolves to a scraped/curated score must NOT be re-estimated —
          // the estimate fills the dotted slug key and shadows the real AA
          // row via exact-normalized matching (qwen3.8:27b-mlx → estimate
          // qwen3-8-27b: 812 shadowed AA rows at 1071-1381).
          const ollamaGdpvalEstimates = estimateOllamaModelsGdpvalAsSlugs(
            ollamaModelNames,
            hasUsableGdpval
          );

          // B1 (setup-independent Ollama capabilities): for each Ollama model,
          // fetch /api/show to get the REAL context length (model_info.*.context_length)
          // and capabilities array (vision/thinking/tools). /api/tags alone doesn't
          // carry context length; /api/show does. Parallel + bounded so 11 models
          // don't stall the scan. Failures per-model are swallowed (conservative:
          // the model just gets no capabilities and the caller falls back to
          // defaults). This replaces the previous hardcoded num_ctx table
          // (ollama-context.ts) which was setup-specific (mirrored gsd-pi).
          const ollamaShowResults = await Promise.all(
            ollamaModelNames.map(async (name: string) => {
              try {
                const show = await fetchJson('http://localhost:11434/api/show', {
                  method: 'POST',
                  body: JSON.stringify({ name }),
                  headers: { 'Content-Type': 'application/json' },
                  timeoutMs: 8_000,
                });
                return { name, show: show as Record<string, unknown> | null };
              } catch {
                return { name, show: null };
              }
            })
          );
          for (const m of d.models ?? []) {
            const id = m.name;
            if (typeof id !== 'string' || !id) continue;
            const showData = ollamaShowResults.find((r) => r.name === id)?.show ?? null;
            const caps = extractCapabilities('ollama', showData ?? m);
            const existing = models.find((x) => x.provider === 'ollama' && x.id === id);
            if (existing) {
              if (!existing.capabilities && caps) existing.capabilities = caps;
            } else {
              const entry: {
                id: string;
                provider: string;
                cost_per_m: number;
                capabilities?: ModelCapabilities;
              } = { id, provider: 'ollama', cost_per_m: 0 };
              if (caps) entry.capabilities = caps;
              models.push(entry);
            }
          }
          // Store estimated GDPval scores under their SLUG keys (not raw refs)
          if (Object.keys(ollamaGdpvalEstimates).length > 0) {
            rt.cache.gdpval_scores = rt.cache.gdpval_scores ?? {};
            for (const [slug, score] of Object.entries(ollamaGdpvalEstimates)) {
              // Don't overwrite an existing authoritative score
              if (rt.cache.gdpval_scores[slug] === undefined) {
                rt.cache.gdpval_scores[slug] = score;
                // Recorded so a score scrape removes it instead of aging it.
                (rt.cache.gdpval_estimated ??= []).push(slug);
              }
            }
            // A2: this only mutated cache.gdpval_scores, NOT metrics.ts's
            // in-memory `gdpval` map that lookupGdp()/resolveSlug() actually
            // read from. Without re-syncing, generateDynamicConfig() (called
            // at the end of this same scan()) would score newly-discovered
            // Ollama models as unscored (gdpval=0) and drop them — they'd
            // only pick up their estimate on the NEXT session's setCache()
            // call. setCache() is additive (Object.assign), so re-calling it
            // here is safe and makes the estimates visible immediately.
            metricsModule.setCache(rt.cache);
          }
        } catch {
          /* local Ollama unavailable: no estimates this pass */
        }
        // ADR-0022 removed the direct-API provider catalog scans: post-ADR-0021 their results were inert
        // cache entries and they were the last reason the router needed
        // raw API key values. Pi's catalog is the source of truth.
        //
        // Alias-shadow rule (2026-09-20 ghost-model incident, generic per
        // Leitplanke 1): a provider whose `pricingAlias` target pi already
        // serves duplicates pi's catalog under a router-internal key — and
        // its scan entries carried `cost_per_m: 0` PLACEHOLDERS that polluted
        // the cache and its diagnostics. Prune stale entries of shadowed
        // alias providers even when THIS scan pass found nothing (all
        // fetches failing must not keep ghosts alive). Pure cache hygiene —
        // runs on every completed scan pass.
        const piKnownProviders = new Set<string>();
        if (rt.sessionCtx?.modelRegistry) {
          try {
            for (const model of rt.sessionCtx.modelRegistry.getAvailable()) {
              piKnownProviders.add(model.provider);
            }
          } catch {
            /* registry without getAvailable(): no prune evidence */
          }
        }
        const redundantProviders = redundantAliasProviders(PROVIDER_MAP, piKnownProviders);
        //
        rt.cache.available_models = pruneRedundantCacheEntries(
          rt.cache.available_models ?? [],
          redundantProviders
        );
        if (models.length) {
          // Merge: keep existing entries for providers not scanned (or whose scan failed).
          const scannedProviders = new Set(models.map((m) => m.provider));
          const kept = (rt.cache.available_models ?? []).filter(
            (m) => !scannedProviders.has(m.provider)
          );
          rt.cache.available_models = [...kept, ...models];
          rt.cache.models_cached = new Date().toISOString();
        }
      }
      rt.saveCache();

      // Probe classifier-fallback candidates and cache the quality-verified
      // list. Runs after the scan saves (so cache.available_models is fresh)
      // and before generateDynamicConfig. The probe is bounded (max 20
      // candidates, 15s timeout per classification case — 3 cases per
      // candidate, stops at 8 successes) and non-fatal —
      // if it fails the classifier falls back to selectClassifierCandidates +
      // the try-each loop at classification time. See
      // src/classifier-cloud-probe.ts.
      try {
        const registry = rt.sessionCtx?.modelRegistry;
        // The probe's completeSimple seam (see probeCompleteSimple below): the
        // method must keep the runtime as receiver, or `this` is undefined.
        const completeSimple = probeCompleteSimple(registry);
        if (registry && completeSimple) {
          await probeAndCache(
            rt.cfg,
            rt.cache,
            {
              findModel: (ref: string) => {
                const i = ref.indexOf('/');
                if (i === -1) return undefined;
                return registry.find(ref.slice(0, i), ref.slice(i + 1));
              },
              completeSimple,
              hasConfiguredAuth: (model: Model<Api>) =>
                typeof registry.hasConfiguredAuth === 'function'
                  ? Boolean(registry.hasConfiguredAuth(model))
                  : true,
            },
            routerLog
          );
          rt.saveCache();
        }
      } catch (probeErr) {
        warnLog(
          '[scan] classifier-fallback probe failed:',
          probeErr instanceof Error ? probeErr.message : String(probeErr)
        );
      }

      // Generate the dynamic configuration FIRST (review M2, 2026-10-07):
      // the local classifier probe can take minutes (up to 6 candidates x
      // 3 cases x 45s cold-start bound) and the dynamic config does not read
      // its result — delaying regeneration by the probe would stall routing
      // and compete with a live classification for the GPU.
      await rt.generateDynamicConfig(force);

      // Derive + probe the LOCAL classifier chain after the dynamic config
      // (ADR-0025 C): candidates come from the Ollama models this scan just
      // found, verified with the same classification cases, persisted as
      // cache.classifier_local_models. Non-fatal — the provisional candidate
      // order applies only before the first probe (review N2, 2026-10-07);
      // after a probe, an empty list is final until a re-probe.
      try {
        await probeLocalClassifierCandidates(
          rt.cfg,
          rt.cache,
          { callOllama, isAvailable: isOllamaAvailable },
          routerLog,
          { force }
        );
        rt.saveCache();
      } catch (probeErr) {
        warnLog(
          '[scan] local classifier probe failed:',
          probeErr instanceof Error ? probeErr.message : String(probeErr)
        );
      }
    } finally {
      rt.scanning = false;
    }
  }

  return { populateLlmMatches, scan };
}
