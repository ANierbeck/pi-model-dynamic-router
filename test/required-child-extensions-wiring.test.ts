// Wiring pin: session_start registers the router as a pi-subagents required
// child extension for THAT session id, session_shutdown disposes it
// (docs/plans/2026-12-13-subagent-required-child-extension.md).
// Red-first per AGENTS.md §4: at RED the module existed but the session_start
// handler never called it — the register spy stayed empty; the suite went
// green only after the event-handlers wiring landed.

import { describe, it, expect, vi } from 'vitest';
import { makeSessionCtx } from './helpers/extension-harness.ts';
import { withRouterEnv } from './helpers/router-env.ts';

vi.mock('../src/required-child-extensions.ts', () => ({
  registerRouterAsRequiredChildExtension: vi.fn(() => false),
  disposeRouterRequiredChildExtension: vi.fn(),
  routerExtensionEntryPath: vi.fn(() => '/canonical/dist/index.js'),
  ROUTER_EXTENSION_ID: 'pi-model-dynamic-router',
}));

import {
  disposeRouterRequiredChildExtension,
  registerRouterAsRequiredChildExtension,
} from '../src/required-child-extensions.ts';

describe('required-child-extension wiring', () => {
  it('session_start registers for the session id; session_shutdown disposes it', async () => {
    await withRouterEnv(
      async (defaultExport, tmpDir) => {
        const onHandlers: Record<string, Array<(ev: unknown, ctx: unknown) => unknown>> = {};
        defaultExport({
          registerTool: vi.fn(),
          registerCommand: vi.fn(),
          registerVirtualModel: vi.fn(),
          registerProvider: vi.fn(),
          setModel: vi.fn(async () => true),
          on: (event: string, handler: (ev: unknown, ctx: unknown) => unknown) =>
            (onHandlers[event] ??= []).push(handler),
        });
        const ctx = makeSessionCtx({
          modelRegistry: {
            getAvailable: () => [],
            find: () => null,
            getApiKeyForProvider: async () => null,
            getRegisteredProviderIds: () => [],
            runtime: { streamSimple: vi.fn() },
          },
          cwd: tmpDir,
        });
        for (const h of onHandlers['session_start'] ?? []) await h({}, ctx);
        expect(registerRouterAsRequiredChildExtension).toHaveBeenCalledWith(
          'harness-session',
          '/canonical/dist/index.js'
        );
        for (const h of onHandlers['session_shutdown'] ?? []) await h({}, ctx);
        expect(disposeRouterRequiredChildExtension).toHaveBeenCalledWith('harness-session');
      },
      { disableNetwork: true }
    );
  });
});
