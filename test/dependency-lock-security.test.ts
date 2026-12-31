// Regression guard for the dependency-security fixes (AGENTS.md section 10):
// Dependabot #42-#45, #48, #51, #53, #54, #56, GHSA-rfgr-cjwv-66j6 and the
// npm-audit ws advisories (fast-uri, undici, minimatch, vite, semver and ws). A later lock refresh can silently
// resolve vulnerable versions again; these pins make a regression a red suite,
// not a silent one (review round on PR #78). Overrides are the last resort and
// appear only where consumer/host pins block an in-range fix.
//
// Original red evidence: against the origin/main lockfile (fast-uri 3.1.8,
// undici 8.10.2) the first two assertions failed.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compareVersions } from './helpers/version-compare';

const lock = JSON.parse(readFileSync(join(process.cwd(), 'package-lock.json'), 'utf8')) as {
  packages: Record<string, { version?: string }>;
};

/** Every version the lockfile resolves for a package (including nested ones). */
function resolvedVersions(name: string): string[] {
  const out = new Set<string>();
  for (const [key, entry] of Object.entries(lock.packages)) {
    if (key === `node_modules/${name}` || key.endsWith(`/node_modules/${name}`)) {
      if (entry.version) out.add(entry.version);
    }
  }
  return [...out];
}

describe('dependency lock security (Dependabot and GHSA pins)', () => {
  it('resolves only patched fast-uri (>= 3.1.9)', () => {
    const versions = resolvedVersions('fast-uri');
    expect(versions.length, 'fast-uri must appear in the lockfile').toBeGreaterThan(0);
    for (const v of versions) {
      expect(
        compareVersions(v, '3.1.9'),
        `fast-uri ${v} is below the patched 3.1.9`
      ).toBeGreaterThanOrEqual(0);
    }
  });

  it('resolves only patched undici (>= 8.12.2)', () => {
    const versions = resolvedVersions('undici');
    expect(versions.length, 'undici must appear in the lockfile').toBeGreaterThan(0);
    for (const v of versions) {
      expect(
        compareVersions(v, '8.12.2'),
        `undici ${v} is below the patched 8.12.2 (host pin regressed or an override forces it?)`
      ).toBeGreaterThanOrEqual(0);
    }
  });

  it("the top-level undici is the host's own pin, so no override is needed (the host pins a patched version since 1.5.0)", () => {
    const host = lock.packages['node_modules/@earendil-works/pi-coding-agent'];
    const pinned = host?.dependencies?.undici;
    expect(pinned, 'the pi host must declare undici in the lockfile').toBeDefined();
    expect(
      compareVersions(pinned!, '8.12.2'),
      `the host pins undici ${pinned}, below the patched 8.12.2`
    ).toBeGreaterThanOrEqual(0);
    expect(
      lock.packages['node_modules/undici']?.version,
      'top-level undici must equal the host pin'
    ).toBe(pinned);
  });

  // Dependabot #51 (minimatch >= 7.0.0, < 11.0.1, DoS via glob amplification)
  // and #53 (CVE-2026-140008, >= 11.0.0, <= 11.0.6, quadratic compile time for
  // long wildcard patterns). ESLint, typescript-estree and Stryker still
  // depend on minimatch 10.x and no release of theirs allows 11, so the fix
  // path is `overrides` (AGENTS.md section 10, third step). The override also
  // lifts the pi host's exact pin. Dev-tool scope only: not bundled into dist.
  // Dependabot #56 (GHSA-p9q2-3w37-w9wr, >= 11.0.0, < 11.0.25, superlinear
  // compile time) raised the floor to 11.0.25; the old ^11.0.9 override left
  // the lock at 11.0.10. The host pins 11.0.13, so the override stays.
  // Red evidence: against the lock with minimatch 11.0.10 this assertion fails.
  it('resolves only patched minimatch (>= 11.0.25)', () => {
    const versions = resolvedVersions('minimatch');
    expect(versions.length, 'minimatch must appear in the lockfile').toBeGreaterThan(0);
    for (const v of versions) {
      expect(
        compareVersions(v, '11.0.25'),
        `minimatch ${v} is below the patched 11.0.25 (the package.json override floor was lowered or dropped?)`
      ).toBeGreaterThanOrEqual(0);
    }
  });

  // Dependabot #54 (vite >= 8.3.0, < 8.3.7, network-exposed dev-server RCE).
  // Dev-only via vitest/@vitest/mocker; no vite config or exposed dev server
  // exists and vite/rolldown are absent from dist. The advisory floor is
  // 8.3.7; this lock resolves 8.4.4. Red evidence: origin/main with 8.3.6
  // fails this assertion; the fixed lock passes all pins.
  it('resolves only patched vite (>= 8.3.7)', () => {
    const versions = resolvedVersions('vite');
    expect(versions.length, 'vite must appear in the lockfile').toBeGreaterThan(0);
    for (const v of versions) {
      expect(
        compareVersions(v, '8.3.7'),
        `vite ${v} is below the patched 8.3.7`
      ).toBeGreaterThanOrEqual(0);
    }
  });

  // GHSA-rfgr-cjwv-66j6 (semver >= 7.0.0, < 7.8.6, ReDoS in range parsing).
  // Dev-only; host 1.11.0 exact-pins 7.8.5 and ships no npm-shrinkwrap.json,
  // so the root override is the remaining fix path. Every resolved copy must
  // move, including the copy consumed by the host.
  // Red evidence: against the pre-override lock (semver 7.8.5) this assertion
  // fails with "semver 7.8.5 is below the patched 7.8.6".
  it('resolves only patched semver (>= 7.8.6)', () => {
    const versions = resolvedVersions('semver');
    expect(versions.length, 'semver must appear in the lockfile').toBeGreaterThan(0);
    for (const v of versions) {
      expect(
        compareVersions(v, '7.8.6'),
        `semver ${v} is below the patched 7.8.6 (the package.json override floor was lowered or dropped?)`
      ).toBeGreaterThanOrEqual(0);
    }
  });

  // GHSA-69rp-mmxg-f33g in minimatch's own matcher package (>= 1.0.1,
  // <= 1.1.10, unbounded memory retention). Red evidence: against 1.1.0.
  it('resolves only patched @isaacs/nonrecursive-glob-match (>= 1.1.11)', () => {
    const versions = resolvedVersions('@isaacs/nonrecursive-glob-match');
    // If minimatch drops the package, remove this pin deliberately.
    expect(versions.length, 'the matcher must appear in the lockfile').toBeGreaterThan(0);
    for (const v of versions) {
      expect(
        compareVersions(v, '1.1.11'),
        `@isaacs/nonrecursive-glob-match ${v} is below the patched 1.1.11`
      ).toBeGreaterThanOrEqual(0);
    }
  });

  // ws < 8.23.4: four DoS advisories (GHSA-rx28-c24h-x234, -w7p6-25gg-jppr,
  // -8862-65x6-997w, -25qv-j4h4-x525). Pulled in by the pi host's provider
  // SDKs, dev-only here. Red evidence: against ws 8.23.0.
  it('resolves only patched ws (>= 8.23.4)', () => {
    const versions = resolvedVersions('ws');
    expect(versions.length, 'ws must appear in the lockfile').toBeGreaterThan(0);
    for (const v of versions) {
      expect(
        compareVersions(v, '8.23.4'),
        `ws ${v} is below the patched 8.23.4`
      ).toBeGreaterThanOrEqual(0);
    }
  });
});
