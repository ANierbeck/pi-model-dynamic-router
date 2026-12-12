// test/mutation-recheck-verdict.test.ts
//
// scripts/lib/recheck-verdict.ts — the verdict of one re-checked mutant, and
// the set of test files a mutant run must not use.
//
// Pinned defect (2026-12-12): `test/release-rehearsal.test.ts` runs `npm pack`,
// whose prepack builds and type-checks the tree. A source mutant that breaks
// the types made that packing test fail, and the recheck counted the failure
// as a behavioural kill: 72 of the 88 "SUITE-KILLED" carry-over rows were such
// build kills, and without that file 68 of them survive. A test that runs the
// build cannot judge a source mutant behaviourally, so mutant runs leave it out.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BUILD_RUNNING_TESTS, verdictFor } from '../scripts/lib/recheck-verdict.ts';

const repoRoot = join(__dirname, '..');

describe('verdictFor', () => {
  it('a test file that fails with a confirmed killer kills the mutant', () => {
    expect(
      verdictFor({
        suiteGreen: false,
        timedOut: false,
        killer: 'test/walk-empty-candidates.test.ts',
      })
    ).toBe('killed');
  });

  it('a green run leaves the mutant alive', () => {
    expect(verdictFor({ suiteGreen: true, timedOut: false })).toBe('survived');
  });

  it('a timed-out run without a confirmed killer is a timeout', () => {
    expect(verdictFor({ suiteGreen: false, timedOut: true })).toBe('timeout');
  });

  it('a failing run without a confirmed killer is unconfirmed', () => {
    expect(verdictFor({ suiteGreen: false, timedOut: false })).toBe('unconfirmed');
  });
});

describe('BUILD_RUNNING_TESTS', () => {
  it('names the packing test, whose failure on a source mutant is a build failure', () => {
    expect(BUILD_RUNNING_TESTS).toContain('test/release-rehearsal.test.ts');
  });

  it('lists every test file that spawns a build or a pack, so none can slip into mutant runs', () => {
    // Code lines only (comments skipped). `npm pack --ignore-scripts` runs no
    // prepack, so it does not build and is not a build runner.
    const buildCall =
      /^(?!\s*\/\/).*(npm['"`,\s]+run['"`,\s]+build|npm['"`,\s]+pack\b(?![^\n]*--ignore-scripts)|npx['"`,\s]+tsc|['"`]tsc['"`])/m;
    const testDir = join(repoRoot, 'test');
    const runsBuild = readdirSync(testDir)
      .filter((f) => f.endsWith('.test.ts') && f !== 'mutation-recheck-verdict.test.ts')
      .filter((f) => buildCall.test(readFileSync(join(testDir, f), 'utf8')))
      .map((f) => `test/${f}`);
    // Positive control: the scan must see the known build runner, or it is vacuous.
    expect(runsBuild).toContain('test/release-rehearsal.test.ts');
    expect(runsBuild.filter((f) => !BUILD_RUNNING_TESTS.includes(f))).toEqual([]);
  });
});
