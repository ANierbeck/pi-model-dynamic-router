/**
 * Register the router as a pi-subagents "required child extension"
 * (docs/plans/2026-12-13-subagent-required-child-extension.md).
 *
 * A foreground child of pi-subagents inherits the parent session's model
 * string. When the parent runs on `router/dynamic` — the virtual model this
 * extension registers — the child cannot resolve it: children load no ambient
 * extensions, so the router (and with it the virtual model) is absent and the
 * launch dies with "model not found" before the first prompt.
 *
 * pi-subagents keeps its required-child-extension registry on a versioned
 * global symbol, `Symbol.for("pi-subagents.required-child-extensions.v1")` →
 * `{ version: 1, bySession: Map }`; its launcher resolves a session's
 * required extensions from there when forking a native child. The router
 * cannot import that package (not a dependency, and unresolvable from the
 * shipped bundle), so this module replicates the v1 contract directly
 * (validated against the pi-subagents bundle, chunk-YARY7JWU.js,
 * 2026-12-13): a frozen snapshot of frozen entries with exactly `id` and
 * `path`, id matching /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/, path canonicalized
 * via realpath and verified to be a file, session id trimmed, non-empty,
 * <=256 chars, no NUL, at most 32 entries per session.
 * `requireForAllRunners` is deliberately omitted — external CLI runners keep
 * their current behaviour.
 *
 * A session's snapshot may already hold entries from another extension (or
 * from InProcess hosts). The router APPENDS its entry to that snapshot and
 * leaves the existing entries untouched, so no other extension is dropped and
 * children still get the router (review 2026-12-13, Sourcery Medium finding:
 * an early return left children without `router/dynamic`).
 *
 * Everything here is fail-open: without pi-subagents the store is an unused
 * global, and a malformed or future-incompatible store is reported once and
 * skipped. The router's own routing never depends on the registration.
 */

import { realpathSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { warnLog } from './logger.ts';

/** The registry symbol shared with pi-subagents across module instances. */
const REGISTRY_KEY = Symbol.for('pi-subagents.required-child-extensions.v1');
/** The extension's identity in the registry: the npm package name. */
export const ROUTER_EXTENSION_ID = 'pi-model-dynamic-router';
/** The host's per-session cap on required child extensions. */
const MAX_EXTENSIONS_PER_SESSION = 32;

/** The frozen snapshot shape the launcher expects per session. */
interface RequiredChildStore {
  version: 1;
  bySession: Map<string, readonly unknown[]>;
}

const warned = new Set<string>();

function warnOnce(key: string, message: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  warnLog(message);
}

/**
 * The extension entry pi loads (`package.json` main), i.e. this very bundle:
 * bundled, `import.meta.url` IS dist/index.js, so `./index.js` self-resolves.
 * In the unbundled src layout (vitest) it does not exist and the result is
 * undefined — registration then fail-opens.
 */
export function routerExtensionEntryPath(): string | undefined {
  try {
    const raw = fileURLToPath(new URL('./index.js', import.meta.url));
    const canonical = realpathSync(raw);
    return statSync(canonical).isFile() ? canonical : undefined;
  } catch {
    return undefined;
  }
}

/** Get the v1 store, creating it when pi-subagents has not run yet; undefined on a malformed store. */
function storeOf(): RequiredChildStore | undefined {
  const root = globalThis as Record<symbol, unknown>;
  const existing = root[REGISTRY_KEY];
  if (existing === undefined) {
    const created: RequiredChildStore = { version: 1, bySession: new Map() };
    root[REGISTRY_KEY] = created;
    return created;
  }
  if (
    typeof existing === 'object' &&
    existing !== null &&
    (existing as RequiredChildStore).version === 1 &&
    (existing as RequiredChildStore).bySession instanceof Map
  ) {
    return existing as RequiredChildStore;
  }
  warnOnce(
    'malformed-store',
    'pi-subagents required-child-extensions registry has an unsupported shape; skipping child registration'
  );
  return undefined;
}

/** One frozen entry in a session's snapshot. */
interface RequiredChildEntry {
  readonly id: string;
  readonly path: string;
}

/** The entries this process wrote, by session id — dispose removes only those. */
const ours = new Map<string, RequiredChildEntry>();

function isOurEntry(candidate: unknown, entryPath?: string): candidate is RequiredChildEntry {
  if (typeof candidate !== 'object' || candidate === null) return false;
  const e = candidate as { id?: unknown; path?: unknown };
  if (e.id !== ROUTER_EXTENSION_ID || typeof e.path !== 'string') return false;
  return entryPath === undefined || e.path === entryPath;
}

/**
 * Register this extension as a required child extension for the session, so
 * every native pi-subagents child of it loads the router and can resolve
 * `router/dynamic`. Appends to a snapshot another extension already
 * registered for the session. No-op (false) without a session id or entry
 * path, when our entry is already registered, at the host's entry cap, or
 * when the global registry is malformed.
 */
export function registerRouterAsRequiredChildExtension(
  sessionId: string | undefined,
  entryPath: string | undefined
): boolean {
  if (typeof sessionId !== 'string') return false;
  const trimmed = sessionId.trim();
  if (!trimmed || trimmed.length > 256 || trimmed.includes('\0')) return false;
  if (typeof entryPath !== 'string' || !entryPath) return false;
  const store = storeOf();
  if (!store) return false;

  const existing = store.bySession.get(trimmed);
  if (existing === undefined) {
    const entry = Object.freeze({ id: ROUTER_EXTENSION_ID, path: entryPath });
    store.bySession.set(trimmed, Object.freeze([entry]));
    ours.set(trimmed, entry);
    return true;
  }
  if (!Array.isArray(existing)) {
    warnOnce(
      `non-array-snapshot:${trimmed}`,
      `pi-subagents required-child-extensions snapshot for session "${trimmed}" is not an array; skipping registration`
    );
    return false;
  }
  // `Array.isArray` narrows to `any[]`; type the snapshot so the spread and
  // the entry lookup stay checked (lint gate: no unsafe any).
  const entries: readonly unknown[] = existing;
  const already = entries.find((e) => isOurEntry(e, entryPath));
  if (already !== undefined && isOurEntry(already, entryPath)) {
    ours.set(trimmed, already); // re-fired session_start: nothing to add
    return false;
  }
  if (entries.length >= MAX_EXTENSIONS_PER_SESSION) {
    warnOnce(
      'entry-cap',
      `pi-subagents required-child-extensions snapshot holds ${MAX_EXTENSIONS_PER_SESSION} entries; skipping registration`
    );
    return false;
  }
  const entry = Object.freeze({ id: ROUTER_EXTENSION_ID, path: entryPath });
  store.bySession.set(trimmed, Object.freeze([...entries, entry]));
  ours.set(trimmed, entry);
  return true;
}

/**
 * Drop this session's registration (session_shutdown), removing only the
 * router's entry: entries another extension registered stay in place, and a
 * snapshot a host replaced wholesale is left untouched.
 */
export function disposeRouterRequiredChildExtension(sessionId: string | undefined): void {
  if (typeof sessionId !== 'string') return;
  const trimmed = sessionId.trim();
  const entry = ours.get(trimmed);
  if (entry === undefined) return;
  ours.delete(trimmed);
  const store = (globalThis as Record<symbol, unknown>)[REGISTRY_KEY] as
    | RequiredChildStore
    | undefined;
  if (store?.version !== 1 || !(store.bySession instanceof Map)) return;
  const current = store.bySession.get(trimmed);
  if (!Array.isArray(current) || !current.includes(entry)) return;
  const rest = current.filter((e) => e !== entry);
  if (rest.length === 0) store.bySession.delete(trimmed);
  else store.bySession.set(trimmed, Object.freeze(rest));
}
