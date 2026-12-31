// CodeQL js/file-system-race (alerts #4, #5) and log forging (alert #9).
//
// The logger checked a file's existence and then used it (existsSync → statSync
// → rename/append). Another Pi session rotating the same log between the two
// calls made the check stale. The race is injected here: a path reports as
// existing, and the next stat or rename of it fails with ENOENT, which is what
// the other process would have caused. Provider error text can carry line
// breaks, which let a remote party forge whole log records.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os, { homedir } from 'node:os';
import path from 'node:path';

const race = vi.hoisted(() => ({
  target: null as string | null,
  op: 'stat' as 'stat' | 'rename',
  rotationError: null as Error | null,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const enoent = (p: string): Error =>
    Object.assign(new Error(`ENOENT: no such file or directory, '${p}'`), { code: 'ENOENT' });
  const mocked = {
    ...actual,
    existsSync: (p: fs.PathLike): boolean => (p === race.target ? true : actual.existsSync(p)),
    statSync: (p: fs.PathLike, ...rest: unknown[]) => {
      if (p === race.target && race.op === 'stat') throw enoent(String(p));
      return (actual.statSync as (...a: unknown[]) => fs.Stats)(p, ...rest);
    },
    renameSync: (from: fs.PathLike, to: fs.PathLike): void => {
      if (from === race.target && race.op === 'rename') {
        if (race.rotationError) throw race.rotationError;
        throw enoent(String(from));
      }
      return actual.renameSync(from, to);
    },
  };
  return { ...mocked, default: mocked };
});

import { appendRotating, writeLogLine } from '../src/logger.ts';

let dir: string;
let logPath: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logger-race-'));
  logPath = path.join(dir, 'router.log');
  race.target = null;
  race.op = 'stat';
  race.rotationError = null;
});

afterEach(() => {
  race.target = null;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('appendRotating under a concurrent rotation (CodeQL js/file-system-race)', () => {
  it('keeps the line when the file vanishes between the existence check and the size read', () => {
    fs.writeFileSync(logPath, 'older record\n');
    race.target = logPath;
    race.op = 'stat';

    appendRotating(logPath, 'new record', { maxBytes: 1_000_000, keep: 2 });

    expect(fs.readFileSync(logPath, 'utf8')).toContain('new record');
  });

  it('does not write a rotation-failure line when another process already moved the rotation source', () => {
    // Rotation: router.log.1 -> router.log.2, then router.log -> router.log.1.
    // The existence check says router.log.1 is there; it is not (moved away).
    fs.writeFileSync(logPath, 'x'.repeat(100) + '\n');
    race.target = `${logPath}.1`;
    race.op = 'rename';

    appendRotating(logPath, 'new record', { maxBytes: 50, keep: 3 });

    const current = fs.readFileSync(logPath, 'utf8');
    expect(current).not.toContain('rotation failed');
    expect(current).toBe('new record\n');
  });

  it('keeps writing when another process has already moved the live log', () => {
    fs.writeFileSync(logPath, 'x'.repeat(100) + '\n');
    race.target = logPath;
    race.op = 'rename';

    appendRotating(logPath, 'new record', { maxBytes: 50, keep: 3 });

    const current = fs.readFileSync(logPath, 'utf8');
    expect(current).not.toContain('rotation failed');
    expect(current.endsWith('new record\n')).toBe(true);
  });

  it('flattens a rotation-failure reason into one record', () => {
    fs.writeFileSync(logPath, 'x'.repeat(100) + '\n');
    race.target = logPath;
    race.op = 'rename';
    race.rotationError = Object.assign(new Error('EACCES: denied\nforged record'), {
      code: 'EACCES',
    });

    appendRotating(logPath, 'new record', { maxBytes: 50, keep: 3 });

    const lines = fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean);
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain('rotation failed');
    expect(lines[1]).toContain('EACCES: denied\\nforged record');
  });

  it('redacts credentials from a rotation-failure reason', () => {
    fs.writeFileSync(logPath, 'x'.repeat(100) + '\n');
    race.target = logPath;
    race.op = 'rename';
    race.rotationError = Object.assign(new Error('EACCES: api_key=PLACEHOLDERrotation'), {
      code: 'EACCES',
    });

    appendRotating(logPath, 'new record', { maxBytes: 50, keep: 3 });

    const current = fs.readFileSync(logPath, 'utf8');
    expect(current).toContain('api_key=[redacted]');
    expect(current).not.toContain('PLACEHOLDERrotation');
  });
});

describe('appendRotating and line breaks in the message (CodeQL alert #9)', () => {
  it('keeps one record per line when a message carries a forged second record', () => {
    appendRotating(
      logPath,
      'provider said: bad\n2026-01-01T00:00:00.000Z  [router] forged record',
      { maxBytes: 1_000_000, keep: 2 }
    );

    const lines = fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean);
    expect(lines).toHaveLength(1);
  });

  it('tags a multi-line record on its first line, after the timestamp', () => {
    // The test setup isolates os.homedir() per file (test/setup/isolate-home.ts),
    // so the router log lands in that home and never in the developer's.
    writeLogLine('2026-01-01T00:00:00.000Z  first line\nsecond line');
    const written = fs.readFileSync(path.join(homedir(), '.pi', 'logs', 'router.log'), 'utf8');
    expect(written).toMatch(
      /^2026-01-01T00:00:00\.000Z\s{2}\[[^\]]+\] first line\\nsecond line\n$/
    );
  });
});
