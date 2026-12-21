// Shared set-up for the score-store retention tests: a scan runner driven
// against a stubbed Artificial Analysis page (same hermetic pattern as
// test/aa-capability-scan-persist.test.ts).

import type { Cache } from '../../src/types.js';

export const GDPVAL_URL = 'https://aa.test/gdpval';
export const DAY = 24 * 60 * 60 * 1000;

/** Scan-runner deps around `cache`; `saveScoreRollback` observes the rollback copy. */
export function makeRt(cache: Cache, saveScoreRollback: (s: unknown) => void = () => {}) {
  return {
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

/** Serve `html` for the GDPval URL and fail every other request. */
export function stubFetch(html: string): void {
  globalThis.fetch = ((url: any) =>
    String(url) === GDPVAL_URL
      ? Promise.resolve(new Response(html, { status: 200 }))
      : Promise.reject(new Error('network disabled during test'))) as typeof fetch;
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

/** One capability record with a reasoning blend (so the scrape counts as fresh). */
export function profileRecord(slug: string, briefcase: number): string {
  const hex12 = Buffer.from(slug).toString('hex').padStart(12, '0').slice(-12);
  return `{"id":"11111111-1111-1111-1111-${hex12}","slug":"${slug}","name":"P ${slug}","shortName":"P","intelligenceIndex":50,"omniscience":40,"hleDiamond":0.6,"briefcaseElo":${briefcase}}`;
}
export function profilesPayload(entries: Array<[string, number]>): string {
  return `{"slug":"gdpval-aa","initialModels":[${entries.map(([s, b]) => profileRecord(s, b)).join(',')}]}`;
}
