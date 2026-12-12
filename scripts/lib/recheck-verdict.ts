// scripts/lib/recheck-verdict.ts — the verdict of one re-checked mutant.
//
// Shared by scripts/mutation-recheck.ts.

/**
 * Test files that run the build (npm pack → prepack → build/tsc). Their
 * failure on a source mutant is a build failure, not a behavioural kill, so
 * mutant runs leave them out. Pinned by test/mutation-recheck-verdict.test.ts.
 */
export const BUILD_RUNNING_TESTS: readonly string[] = ['test/release-rehearsal.test.ts'];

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
