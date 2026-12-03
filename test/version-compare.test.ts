// Unit cases for the version comparison behind test/dependency-lock-security.test.ts.
// A prerelease of the patched floor (11.0.7-beta) is OLDER than the floor, so a
// lock resolving it must fail the security guard (Sourcery review of PR #227).

import { describe, it, expect } from 'vitest';
import { compareVersions } from './helpers/version-compare';

describe('compareVersions', () => {
  it('compares numeric segments numerically, not lexically', () => {
    expect(compareVersions('3.1.10', '3.1.9')).toBeGreaterThan(0);
  });

  it('treats missing segments as 0', () => {
    expect(compareVersions('8.12', '8.12.0')).toBe(0);
  });

  it('orders a higher core version above the floor', () => {
    expect(compareVersions('11.0.8-rc.1', '11.0.7')).toBeGreaterThan(0);
  });

  it('orders a prerelease of the floor version below the floor', () => {
    expect(compareVersions('11.0.7-beta.1', '11.0.7')).toBeLessThan(0);
  });

  it('ignores build metadata', () => {
    expect(compareVersions('11.0.7+build.5', '11.0.7')).toBe(0);
  });
});
