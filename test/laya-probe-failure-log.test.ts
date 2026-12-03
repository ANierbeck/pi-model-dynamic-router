// A failed availability probe must leave a line in the log. Before, probeLaya
// marked the stage down without a word: a cold sidecar answering slower than
// timeout_ms (about 2.5 s in a 2-CPU container against the 1500 ms default)
// made every prompt fall through to the chain with nothing in router.log to
// say why. The classify path already logs; the probe path now does too.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as http from 'node:http';
import * as classifier from '../src/laya-classifier.ts';
import * as loggerModule from '../src/logger.ts';

let server: http.Server;
let endpoint = '';
const hung: http.ServerResponse[] = [];

beforeEach(async () => {
  classifier.resetLayaAvailability();
  server = http.createServer((req) => {
    req.resume();
    req.on('end', () => {
      // Never answered: the probe aborts at its timeout.
    });
    hung.push(req.socket as never);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of hung.splice(0)) s.destroy();
  await new Promise<void>((r) => server.close(() => r()));
});

describe('probeLaya failure', () => {
  it('logs why the stage went down (a slow cold start is not silent)', async () => {
    const warn = vi.spyOn(loggerModule, 'warnLog').mockImplementation(() => {});
    expect(await classifier.probeLaya(endpoint, 120)).toBe(false);
    expect(classifier.layaAvailabilityState()).toBe('down');
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('integrations.laya') && l.includes('probe failed'))).toBe(
      true
    );
    expect(lines.some((l) => l.includes('timed out after 120ms'))).toBe(true);
  });

  it('logs nothing on a healthy probe', async () => {
    server.close();
    server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            category: 'design',
            confidence: 0.6,
            probabilities: { design: 0.6 },
            ms: 1,
          })
        );
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const ep = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const warn = vi.spyOn(loggerModule, 'warnLog').mockImplementation(() => {});
    expect(await classifier.probeLaya(ep, 1000)).toBe(true);
    expect(warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('probe'))).toEqual([]);
  });
});

// Sourcery PR #226: the sidecar's error body is embedded in the message. A
// loopback service must not be able to forge log records (newlines) or flood
// the log (size) through it, on the probe path or the classify path.
describe('failure log lines are sanitized', () => {
  const EVIL = `boom\n[router] FAKE RECORD ${'x'.repeat(5000)}`;

  async function serve500(): Promise<string> {
    server.close();
    server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(500);
        res.end(EVIL);
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  }

  const lineOf = (warn: ReturnType<typeof vi.spyOn>, needle: string) =>
    warn.mock.calls.map((c) => String(c[0])).find((l) => l.includes(needle)) ?? '';

  it('probe failure: one line, capped', async () => {
    const ep = await serve500();
    const warn = vi.spyOn(loggerModule, 'warnLog').mockImplementation(() => {});
    expect(await classifier.probeLaya(ep, 1000)).toBe(false);
    const line = lineOf(warn, 'probe failed');
    expect(line).not.toBe('');
    expect(line).not.toMatch(/[\r\n]/);
    expect(line.length).toBeLessThan(600);
  });

  it('classify failure after a healthy probe: one line, capped', async () => {
    let healthy = true;
    server.close();
    server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (healthy) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              category: 'design',
              confidence: 0.6,
              probabilities: { design: 0.6 },
              ms: 1,
            })
          );
        } else {
          res.writeHead(500);
          res.end(EVIL);
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const ep = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    expect(await classifier.probeLaya(ep, 1000)).toBe(true);
    healthy = false;
    const warn = vi.spyOn(loggerModule, 'warnLog').mockImplementation(() => {});
    await classifier.classifyWithLaya('hello', undefined, {
      cfg: {
        integrations: {
          laya: {
            enabled: true,
            checkpoint: 'x/y',
            timeout_ms: 1000,
            confidence_threshold: 0,
            endpoint: ep,
          },
        },
      } as never,
      checkpoint: 'x/y',
    });
    const line = lineOf(warn, 'classify failed');
    expect(line).not.toBe('');
    expect(line).not.toMatch(/[\r\n]/);
    expect(line.length).toBeLessThan(600);
  });
});
