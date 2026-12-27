// A provider error can echo request headers or auth material. sanitizeForLog
// covered the transcript and some log lines; other warnLog/errorLog calls wrote
// the raw text. The router log redacts at its one write path, so no caller can
// forget it. The values below are made-up placeholders, not credentials.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { errorLog, warnLog } from '../src/logger.ts';

const readLog = (): string =>
  fs.readFileSync(path.join(homedir(), '.pi', 'logs', 'router.log'), 'utf8');

describe('router.log redacts credentials from every record', () => {
  it('redacts a bearer value and a key pair passed as the extra of a warning', () => {
    warnLog('[classifier] Cloud model p/m failed', 'Authorization: Bearer PLACEHOLDER-ONE');
    warnLog('[router] Skipping p/m: {"api_key": "PLACEHOLDER-TWO"}');

    const log = readLog();
    expect(log).not.toContain('PLACEHOLDER');
    expect(log).toContain('Bearer [redacted]');
    expect(log).toContain('"api_key": "[redacted]');
  });

  it('redacts an error object’s message and stack', () => {
    errorLog('[router] request failed', new Error('401 for access_token=PLACEHOLDER-THREE'));

    expect(readLog()).not.toContain('PLACEHOLDER');
  });

  it('keeps words that merely contain "sk-"', () => {
    warnLog('[router] task-classification skipped: disk-pressure on risk-averse path');

    expect(readLog()).toContain('task-classification skipped: disk-pressure on risk-averse path');
  });

  it('still redacts an sk- key after a quote, an equals sign or a bracket', () => {
    warnLog('[router] rejected "sk-PLACEHOLDERfour" auth=sk-PLACEHOLDERfive (sk-PLACEHOLDERsix)');

    expect(readLog()).not.toContain('PLACEHOLDER');
  });

  it('redacts an sk- key after a literal escape, a URL-encoded "=" or a colour code', () => {
    warnLog(String.raw`[router] body: line\nsk-PLACEHOLDERseven auth%3Dsk-PLACEHOLDEReight`);
    warnLog('[router] \u001b[31msk-PLACEHOLDERnine\u001b[0m');

    expect(readLog()).not.toContain('PLACEHOLDER');
  });

  it('redacts key pairs inside an escaped JSON string', () => {
    warnLog(String.raw`[router] 401: {"error":"{\"api_key\":\"PLACEHOLDERten\"}"}`);

    expect(readLog()).not.toContain('PLACEHOLDER');
  });

  it('redacts compound key names and keeps words that merely end in "key"', () => {
    warnLog('[router] privateKey: PLACEHOLDERa secret_key=PLACEHOLDERb x-api-key: PLACEHOLDERc');
    warnLog('[router] skipping ollama/turkey:7b, monkey: banana');

    const log = readLog();
    expect(log).not.toContain('PLACEHOLDER');
    expect(log).toContain('skipping ollama/turkey:7b, monkey: banana');
  });
});
