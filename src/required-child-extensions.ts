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
 * 2026-12-13): one registration per session, a frozen snapshot of frozen
 * entries with exactly `id` and `path`, id matching
 * /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/, path canonicalized via realpath and
 * verified to be a file, session id trimmed, non-empty, <=256 chars, no NUL.
 * `requireForAllRunners` is deliberately omitted — external CLI runners keep
 * their current behaviour.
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

/** The frozen snapshot shape the launcher expects per session. */
interface RequiredChildStore {
  version: 1;
  bySession: Map<string, readonly unknown[]>;
}

let warnedMalformedStore = false;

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
  if (!warnedMalformedStore) {
    warnedMalformedStore = true;
    warnLog(
      'pi-subagents required-child-extensions registry has an unsupported shape; skipping child registration'
    );
  }
  return undefined;
}

/** The snapshots this process wrote, by session id — dispose only removes ours. */
const ours = new Map<string, readonly unknown[]>();

/**
 * Register this extension as a required child extension for the session, so
 * every native pi-subagents child of it loads the router and can resolve
 * `router/dynamic`. No-op (false) without a session id or entry path, when a
 * registration already exists for the session, or when the global registry is
 * malformed.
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
  if (store.bySession.has(trimmed)) return false; // already registered — never replace
  const snapshot = Object.freeze([Object.freeze({ id: ROUTER_EXTENSION_ID, path: entryPath })]);
  store.bySession.set(trimmed, snapshot);
  ours.set(trimmed, snapshot);
  return true;
}

/**
 * Drop this session's registration (session_shutdown). A snapshot another
 * host registered over ours stays untouched.
 */
export function disposeRouterRequiredChildExtension(sessionId: string | undefined): void {
  if (typeof sessionId !== 'string') return;
  const trimmed = sessionId.trim();
  const snapshot = ours.get(trimmed);
  if (snapshot === undefined) return;
  ours.delete(trimmed);
  const store = (globalThis as Record<symbol, unknown>)[REGISTRY_KEY] as
    | RequiredChildStore
    | undefined;
  if (store?.version !== 1 || !(store.bySession instanceof Map)) return;
  if (store.bySession.get(trimmed) === snapshot) store.bySession.delete(trimmed);
}
