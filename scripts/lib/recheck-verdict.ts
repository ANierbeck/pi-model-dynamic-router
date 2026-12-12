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

/**
 * Type-checks the mutated copy and applies the copy policy for the result.
 * A type-check that hit the time cap says nothing about the mutant, so it is
 * treated as "does not type-check": the build-running tests are left out and
 * the behavioural tests still run (fewer kills possible, never a false one).
 */
export async function prepareMutantCopy(opts: {
  dir: string;
  sourceDir: string;
  typeCheck: (dir: string) => Promise<{ checks: boolean; timedOut: boolean }>;
}): Promise<{ typeChecks: boolean }> {
  const result = await opts.typeCheck(opts.dir);
  const typeChecks = result.checks && !result.timedOut;
  applyCopyPolicy({ dir: opts.dir, sourceDir: opts.sourceDir, typeChecks });
  return { typeChecks };
}

/**
 * Validates a `--tests` selection against the copy policy. Returns an error
 * message, or null when the selection is usable.
 */
export function checkTestSelection(tests: readonly string[]): string | null {
  const selfTest = tests.find((t) => TOOL_SELF_TESTS.includes(t));
  if (selfTest) return `--tests names ${selfTest}, which never runs in a mutant copy`;
  return null;
}

/** True when every selected test is build-running, so a type-invalid mutant has nothing left to run. */
export function selectionVanishes(tests: readonly string[]): boolean {
  return tests.length > 0 && tests.every((t) => BUILD_RUNNING_TESTS.includes(t));
}
