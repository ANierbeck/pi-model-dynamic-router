// test/mutation-recheck-verdict.test.ts
//
// scripts/lib/recheck-verdict.ts — the verdict of one re-checked mutant, the
// test files a mutant copy must not run, and the copy policy that applies it.
//
// Pinned defect (2026-12-12): `test/release-rehearsal.test.ts` runs `npm pack`,
// whose prepack builds and type-checks the tree. A source mutant that breaks
// the types made that packing test fail, and the recheck counted the failure
// as a behavioural kill: 72 of the 88 "SUITE-KILLED" carry-over rows were such
// build kills. The rule now: a mutant that does NOT type-check runs without the
// build-running tests, because their failure is a build failure, not behaviour.
// A mutant that type-checks keeps every test, so a real packaging regression
// still counts as a kill.
//
// The tool's own tests (this file) never run in a mutant copy: they judge the
// tool, not the source, and their guard assertions need the real tree.

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyCopyPolicy,
  BUILD_RUNNING_TESTS,
  checkTestSelection,
  prepareMutantCopy,
  selectionVanishes,
  TOOL_SELF_TESTS,
  verdictFor,
} from '../scripts/lib/recheck-verdict.ts';

const repoRoot = join(__dirname, '..');

// Code lines only (// and JSDoc ` * ` lines skipped). `npm pack --ignore-scripts`
// runs no prepack. Matches string form (`npm run build`), argv-array form
// (`['run', 'build']`, `['pack']`), a tsc call, and an import of the rehearsal
// module, whose entry point runs the build.
const BUILD_CALL =
  /^(?!\s*(\/\/|\*|\/\*)).*(npm['"`,\s[\]]+run['"`,\s[\]]+build\b|npm['"`,\s[\]]+pack\b(?![^\n]*--ignore-scripts)|\btsc\b|from ['"][^'"]*release-rehearsal)/m;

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

describe('applyCopyPolicy', () => {
  let work: string;
  let source: string;
  let copy: string;

  const write = (root: string, rel: string, text: string): void => {
    mkdirSync(join(root, rel.split('/').slice(0, -1).join('/')), { recursive: true });
    writeFileSync(join(root, rel), text);
  };

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'recheck-policy-'));
    source = join(work, 'source');
    copy = join(work, 'copy');
    for (const rel of [...BUILD_RUNNING_TESTS, ...TOOL_SELF_TESTS, 'test/ordinary.test.ts']) {
      write(source, rel, `// from source: ${rel}`);
      write(copy, rel, `// from source: ${rel}`);
    }
  });
  afterEach(() => {
    rmSync(work, { recursive: true, force: true });
  });

  it('a mutant that does not type-check runs without the build-running tests', () => {
    applyCopyPolicy({ dir: copy, sourceDir: source, typeChecks: false });
    for (const rel of BUILD_RUNNING_TESTS) expect(() => readFileSync(join(copy, rel))).toThrow();
    expect(readFileSync(join(copy, 'test/ordinary.test.ts'), 'utf8')).toContain('ordinary');
  });

  it('a mutant that type-checks keeps the build-running tests, so a packaging regression still counts', () => {
    applyCopyPolicy({ dir: copy, sourceDir: source, typeChecks: false });
    applyCopyPolicy({ dir: copy, sourceDir: source, typeChecks: true });
    for (const rel of BUILD_RUNNING_TESTS) {
      expect(readFileSync(join(copy, rel), 'utf8')).toBe(`// from source: ${rel}`);
    }
  });

  it('the tool self-tests never run in a mutant copy, whatever the type check says', () => {
    applyCopyPolicy({ dir: copy, sourceDir: source, typeChecks: true });
    for (const rel of TOOL_SELF_TESTS) expect(() => readFileSync(join(copy, rel))).toThrow();
  });
});

describe('prepareMutantCopy — the wiring between the type check and the copy policy', () => {
  const setup = (): { source: string; copy: string; cleanup: () => void } => {
    const work = mkdtempSync(join(tmpdir(), 'recheck-prepare-'));
    const source = join(work, 'source');
    const copy = join(work, 'copy');
    for (const rel of BUILD_RUNNING_TESTS) {
      for (const root of [source, copy]) {
        mkdirSync(join(root, 'test'), { recursive: true });
        writeFileSync(join(root, rel), '// build runner');
      }
    }
    return { source, copy, cleanup: () => rmSync(work, { recursive: true, force: true }) };
  };
  const exists = (root: string, rel: string): boolean => {
    try {
      readFileSync(join(root, rel));
      return true;
    } catch {
      return false;
    }
  };

  it('a failing type check removes the build-running tests from the copy', async () => {
    const { source, copy, cleanup } = setup();
    try {
      const res = await prepareMutantCopy({
        dir: copy,
        sourceDir: source,
        typeCheck: async () => ({ checks: false, timedOut: false }),
      });
      expect(res.typeChecks).toBe(false);
      for (const rel of BUILD_RUNNING_TESTS) expect(exists(copy, rel)).toBe(false);
    } finally {
      cleanup();
    }
  });

  it('a passing type check keeps them', async () => {
    const { source, copy, cleanup } = setup();
    try {
      const res = await prepareMutantCopy({
        dir: copy,
        sourceDir: source,
        typeCheck: async () => ({ checks: true, timedOut: false }),
      });
      expect(res.typeChecks).toBe(true);
      for (const rel of BUILD_RUNNING_TESTS) expect(exists(copy, rel)).toBe(true);
    } finally {
      cleanup();
    }
  });

  it('a type check that timed out is not read as a pass: the build-running tests are left out', async () => {
    const { source, copy, cleanup } = setup();
    try {
      const res = await prepareMutantCopy({
        dir: copy,
        sourceDir: source,
        typeCheck: async () => ({ checks: false, timedOut: true }),
      });
      expect(res.typeChecks).toBe(false);
      for (const rel of BUILD_RUNNING_TESTS) expect(exists(copy, rel)).toBe(false);
    } finally {
      cleanup();
    }
  });
});

describe('--tests selection', () => {
  it('refuses a tool self-test, which never runs in a mutant copy', () => {
    expect(checkTestSelection([TOOL_SELF_TESTS[0]])).toContain(TOOL_SELF_TESTS[0]);
    expect(checkTestSelection(['test/walk-empty-candidates.test.ts'])).toBeNull();
    expect(checkTestSelection([])).toBeNull();
  });

  it('a selection of only build-running tests vanishes for a type-invalid mutant', () => {
    expect(selectionVanishes([...BUILD_RUNNING_TESTS])).toBe(true);
    expect(selectionVanishes([...BUILD_RUNNING_TESTS, 'test/ordinary.test.ts'])).toBe(false);
    expect(selectionVanishes([])).toBe(false);
  });
});

describe('BUILD_RUNNING_TESTS', () => {
  it('names the packing test, whose failure on a source mutant is a build failure', () => {
    expect(BUILD_RUNNING_TESTS).toContain('test/release-rehearsal.test.ts');
  });

  it('the scan pattern matches each build-call form and skips comments and --ignore-scripts', () => {
    const hit = (line: string): boolean => BUILD_CALL.test(line);
    expect(hit("execSync('npm run build')")).toBe(true);
    expect(hit("spawnSync('npm', ['run', 'build'])")).toBe(true);
    expect(hit("execFileSync('npm', ['pack', '--json'])")).toBe(true);
    expect(hit("execSync('npx tsc --noEmit')")).toBe(true);
    expect(hit("import { rehearsal } from '../scripts/release-rehearsal.ts';")).toBe(true);
    expect(hit("execFileSync('npm', ['pack', '--dry-run', '--ignore-scripts'])")).toBe(false);
    expect(hit('// runs npm run build here')).toBe(false);
    expect(hit(' * the tsc step of the build')).toBe(false);
  });

  it('lists every test file that runs a build or a pack, at any depth, so none slips through', () => {
    // Code lines only. `npm pack --ignore-scripts` runs no prepack. Importing the
    // rehearsal module runs the build through its entry point.
    const buildCall = BUILD_CALL;
    const testRoot = join(repoRoot, 'test');
    const walk = (rel: string): string[] =>
      readdirSync(join(testRoot, rel), { withFileTypes: true }).flatMap((e) =>
        e.isDirectory()
          ? walk(join(rel, e.name))
          : e.name.endsWith('.test.ts')
            ? [join('test', rel, e.name)]
            : []
      );
    const runsBuild = walk('')
      .filter((f) => f !== 'test/mutation-recheck-verdict.test.ts')
      .filter((f) => buildCall.test(readFileSync(join(repoRoot, f), 'utf8')));
    // Positive control: the scan must see the known build runner, or it is vacuous.
    expect(runsBuild).toContain('test/release-rehearsal.test.ts');
    expect(runsBuild.filter((f) => !BUILD_RUNNING_TESTS.includes(f))).toEqual([]);
  });
});
