// PI_BUILTIN_PROVIDER_IDS must cover every provider id in the installed Pi
// catalog. The list is the load-time Ü1 guard (AGENTS.md §6): a model group
// named like a builtin provider is never registered, because
// pi.registerProvider REPLACES that provider's models wholesale. The list said
// "keep in sync when bumping the pi version", but nothing checked it, and three
// ids of the 1.8.0 catalog (azure, qwen-token-plan-individual-cn, typesafe)
// were missing. A user group named e.g. "azure" would have wiped Pi's azure
// catalog: the session_start re-check skips ids the router registered itself.
//
// The catalog is read from the pi-ai devDependency, so every host alignment
// round (AGENTS.md §10) fails here first when Pi adds a provider.

import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { describe, it, expect } from 'vitest';

import { PI_BUILTIN_PROVIDER_IDS } from '../src/providers.ts';

const DATA_DIR = fileURLToPath(
  new URL('../node_modules/@earendil-works/pi-ai/dist/providers/data/', import.meta.url)
);

/** Every `provider` field of a model entry in Pi's shipped catalog. */
function hostProviderIds(): Set<string> {
  const ids = new Set<string>();
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (node && typeof node === 'object') {
      const rec = node as Record<string, unknown>;
      if (typeof rec.provider === 'string' && typeof rec.id === 'string') ids.add(rec.provider);
      for (const value of Object.values(rec)) walk(value);
    }
  };
  for (const file of readdirSync(DATA_DIR).filter((f) => f.endsWith('.json'))) {
    walk(JSON.parse(readFileSync(path.join(DATA_DIR, file), 'utf8')));
  }
  return ids;
}

describe('PI_BUILTIN_PROVIDER_IDS stays in sync with the Pi catalog', () => {
  const host = hostProviderIds();

  it('reads a real catalog (guards against a moved data directory)', () => {
    expect(host.size).toBeGreaterThan(20);
  });

  it('lists every provider id the installed Pi ships', () => {
    const missing = [...host].filter((id) => !PI_BUILTIN_PROVIDER_IDS.has(id)).sort();
    expect(missing).toEqual([]);
  });
});
