// scripts/lib/recheck-verdict.ts — the verdict of one re-checked mutant, and the
// copy policy that decides which test files a mutant copy runs.
//
// Shared by scripts/mutation-recheck.ts.

import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Test files that run the build (npm pack → prepack → build/tsc). When a mutant
 * does not type-check, their failure is a build failure, not behaviour, so such
 * a mutant runs without them. Pinned by test/mutation-recheck-verdict.test.ts.
 */
export const BUILD_RUNNING_TESTS: readonly string[] = ['test/release-rehearsal.test.ts'];

/** Tests of the recheck tool itself. They judge the tool, never the source, so they never run in a mutant copy. */
export const TOOL_SELF_TESTS: readonly string[] = ['test/mutation-recheck-verdict.test.ts'];

export interface VerdictInput {
  /** The test run on the mutated copy exited 0. */
  suiteGreen: boolean;
  /** The test run on the mutated copy was killed by the time cap. */
  timedOut: boolean;
  /** A failing test file confirmed as killer (red alone on the mutant, green alone on the baseline). */
  killer?: string;
}

export type RecheckVerdict = 'killed' | 'survived' | 'timeout' | 'unconfirmed';

export function verdictFor(input: VerdictInput): RecheckVerdict {
  if (input.suiteGreen) return 'survived';
  if (input.killer) return 'killed';
  if (input.timedOut) return 'timeout';
  return 'unconfirmed';
}

/**
 * Sets the test files of a mutant copy: the tool's self-tests are always
 * removed; the build-running tests are removed only when the mutant does not
 * type-check, and restored from the source tree when it does.
 */
export function applyCopyPolicy(opts: {
  dir: string;
  sourceDir: string;
  typeChecks: boolean;
}): void {
  for (const rel of TOOL_SELF_TESTS) rmSync(join(opts.dir, rel), { force: true });
  for (const rel of BUILD_RUNNING_TESTS) {
    const target = join(opts.dir, rel);
    if (opts.typeChecks) {
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(opts.sourceDir, rel), target);
    } else {
      rmSync(target, { force: true });
    }
  }
}
