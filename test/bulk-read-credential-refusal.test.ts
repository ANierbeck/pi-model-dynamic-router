/**
 * bulk_read refuses credential stores and key material.
 *
 * Review 2026-12-13 (Sourcery High finding on PR #245): registering the
 * router as a pi-subagents required child extension puts the router's tools
 * into child sessions, and pi-subagents filters only BUILTIN tools against a
 * child's allowlist — the router's `bulk_read` reads with raw `fs` and sends
 * the content to a model, bypassing Pi's permission system. A prompt-injected
 * child task could therefore have host files read and shipped to a model.
 * The guard keeps bulk_read away from the highest-value targets (keys,
 * credential stores, `.env` files) and routes them to the permission-gated
 * `read` tool instead.
 *
 * Red-first per AGENTS.md §4: at RED `isCredentialPath` did not exist
 * ("No isCredentialPath export is defined on the mock" / undefined is not a
 * function) and the refusal error never fired.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isCredentialPath, executeBulkRead } from '../src/bulk-read.ts';
import type { Config } from '../src/types.ts';

const enabledCfg = { model_groups: {}, delegation: { enabled: true } } as unknown as Config;

describe('isCredentialPath', () => {
  it('flags credential stores and key material', () => {
    const flagged = [
      '/home/u/.ssh/id_rsa',
      '/home/u/.ssh/config',
      '/home/u/.aws/credentials',
      '/home/u/.gnupg/secring.gpg',
      '/home/u/.kube/config',
      '/home/u/.pi/agent/auth.json',
      '/repo/.env',
      '/repo/.env.local',
      '/repo/server.pem',
      '/repo/client.key',
      '/repo/bundle.p12',
      '/home/u/.netrc',
      '/home/u/.npmrc',
      '/home/u/.git-credentials',
      'C:\\Users\\u\\.ssh\\id_ed25519',
      '/home/u/.docker/config.json',
      '/home/u/.config/gcloud/application_default_credentials.json',
      '/home/u/.config/gh/hosts.yml',
      '/home/u/.azure/msal_token_cache.json',
    ];
    for (const p of flagged) expect(isCredentialPath(p), p).toBe(true);
  });

  it('leaves ordinary source and document paths readable', () => {
    const allowed = [
      '/repo/src/tools.ts',
      '/repo/docs/architecture.md',
      '/repo/notes/env.md',
      '/repo/keys.example.json',
      '/repo/package.json',
      '/repo/test/.envrc.md',
      'README.md',
    ];
    for (const p of allowed) expect(isCredentialPath(p), p).toBe(false);
  });
});

describe('executeBulkRead credential refusal', () => {
  it('refuses a call whose paths are all credential-like, before any read', async () => {
    await expect(
      executeBulkRead(
        { question: 'what is in here', paths: ['/home/u/.ssh/id_rsa'] },
        null,
        enabledCfg
      )
    ).rejects.toThrow(/refusing to read credential-like path/i);
  });

  it('does not refuse an ordinary path (the guard is narrow)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bulk-read-guard-'));
    const file = path.join(dir, 'plain.ts');
    fs.writeFileSync(file, 'export const x = 1;\n');
    // The guard passes; the call then fails on the missing registry — which is
    // the proof the refusal did NOT fire.
    await expect(
      executeBulkRead({ question: 'q', paths: [file] }, null, enabledCfg)
    ).rejects.toThrow(/is not registered/);
  });
});
