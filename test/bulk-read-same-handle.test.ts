// CodeQL js/file-system-race (alert #3). checkReadBlock stat()ed the path, then
// read the path again. A file replaced in between made the size decision and
// the line count describe two different files. The decision must come from the
// handle that is read, and that handle must be closed again.
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkReadBlock } from '../src/bulk-read';
import type { Config } from '../src/types';

describe('checkReadBlock decides on the bytes it reads (CodeQL alert #3)', () => {
  it('blocks a large file even when a path-based stat reports a small size', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'read-same-handle-'));
    const p = path.join(dir, 'big.md');
    fs.writeFileSync(p, Array.from({ length: 2000 }, (_, i) => `line ${i}`).join('\n'));
    const cfg = { delegation: { enabled: true, block_lines: 350 } } as unknown as Config;

    // The path now reports a small file: the stale answer a replaced file would give.
    const statSpy = vi
      .spyOn(fs, 'statSync')
      .mockReturnValue({ isFile: () => true, size: 10 } as unknown as fs.Stats);
    const readSpy = vi.spyOn(fs, 'readFileSync');
    const closeSpy = vi.spyOn(fs, 'closeSync');
    let result;
    try {
      result = checkReadBlock({ toolName: 'read', input: { path: p } }, cfg, undefined);
      // The text comes from the descriptor opened for the decision, not from the path.
      expect(readSpy).toHaveBeenCalledWith(expect.any(Number), 'utf8');
      expect(closeSpy).toHaveBeenCalled();
    } finally {
      statSpy.mockRestore();
      readSpy.mockRestore();
      closeSpy.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }

    expect(result?.block).toBe(true);
  });
});
