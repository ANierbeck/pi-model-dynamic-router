// Shared set-up for the score-store retention tests: a scan runner driven
// against a stubbed Artificial Analysis page (same hermetic pattern as
// test/aa-capability-scan-persist.test.ts).

import type { Cache } from '../../src/types.js';

export const GDPVAL_URL = 'https://aa.test/gdpval';
/** The models-leaderboard page: the id -> slug map AND the capability columns. */
export const MODELS_URL = 'https://aa.test/models';
export const DAY = 24 * 60 * 60 * 1000;

/**
 * Scan-runner deps around `cache`; `saveScoreRollback` observes the rollback
 * copy. `leaderboardModelsUrl` switches the models page on (default: off, as
 * in a config without `leaderboard_models_url`).
 */
export function makeRt(
  cache: Cache,
  saveScoreRollback: (s: unknown) => void = () => {},
  leaderboardModelsUrl?: string
) {
  return {
    LEADERBOARD_MODELS_URL: leaderboardModelsUrl,
    cache,
    cacheManager: { saveCache: () => {}, saveScoreRollback },
    cfg: {} as any,
    GDPVAL_URL,
    generateDynamicConfig: async () => {},
    MODELS_TTL: 30 * DAY,
    saveCache: () => {},
    scanning: false,
    sessionCtx: {},
  } as any;
}

/**
 * Serve `html` for the GDPval URL, `modelsPage` for the models URL (when
 * given) and fail every other request.
 */
export function stubFetch(html: string, modelsPage?: string): void {
  globalThis.fetch = ((url: any) => {
    if (String(url) === GDPVAL_URL) return Promise.resolve(new Response(html, { status: 200 }));
    if (modelsPage !== undefined && String(url) === MODELS_URL)
      return Promise.resolve(new Response(modelsPage, { status: 200 }));
    return Promise.reject(new Error('network disabled during test'));
  }) as typeof fetch;
}

/** One Format B leaderboard row plus its slug/name pair: score + provenance. */
export function row(slug: string, elo: number, creator = 'V'): string {
  const name = `Name ${slug}`;
  return (
    `{"slug":"${slug}","name":"${name}"}` +
    `{"id":"id-${slug}","displayName":"${name}","creator":{"name":"${creator}"},"elo":${elo},"confidenceInterval":"-1 / +1","releaseDate":"2026-01-01"}`
  );
}

/** `n` numbered scores `<prefix>0..`. */
export function keys(prefix: string, n: number, value = 1000): Record<string, number> {
  return Object.fromEntries(Array.from({ length: n }, (_, i) => [`${prefix}${i}`, value + i]));
}

/**
 * One models-page record with a reasoning blend (so the scrape counts as
 * fresh): briefcase from `aa-briefcase`, reasoning = (50 + 40 + 100 * 0.6) / 3.
 */
export function profileRecord(slug: string, briefcase: number): string {
  const hex12 = Buffer.from(slug).toString('hex').padStart(12, '0').slice(-12);
  return `{"id":"11111111-1111-1111-1111-${hex12}","release":{"slug":"${slug}","name":"P ${slug}"},"name":"P ${slug} (Max)","shortName":"P","suffix":"Max","deprecated":false,"intelligenceIndex":50,"omniscience":40,"scores":{"aa-briefcase":${briefcase},"hle-diamond":0.6}}`;
}
/** A models page that carries one capability record per entry. */
export function modelsPagePayload(entries: Array<[string, number]>): string {
  return entries.map(([s, b]) => profileRecord(s, b)).join('');
}
