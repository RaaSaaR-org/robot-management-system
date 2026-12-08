/**
 * @file features.ts
 * @description Feature flags for optional subsystems. Mirrors the
 * NATS/RustFS pattern — each flag defaults to a safe value, is read
 * at startup, and lets the rest of the codebase gate behaviour behind
 * a simple boolean without reading `process.env` in hot paths.
 * @feature config
 */

function readBoolFlag(name: string, defaultValue: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined) return defaultValue;
  return raw === 'true' || raw === '1';
}

/**
 * Row-level multi-tenancy (TASK-155).
 *
 * When `false` (default): single-tenant mode. Prisma extension is a
 * no-op, tenantId columns stay NULL, no auth/UI changes are visible.
 * When `true`: every query against an allowlisted model is scoped
 * by the caller's tenantId, sourced from AsyncLocalStorage.
 */
export const MULTI_TENANCY_ENABLED = readBoolFlag('MULTI_TENANCY_ENABLED', false);

/**
 * Default tenant slug used by the backfill migration and by dev-mode
 * auth (AUTH_DISABLED=true) so local development stays single-tenant
 * even when the flag is on.
 */
export const DEFAULT_TENANT_ID = 'default';

/**
 * Robot-wide per-user control leases (TASK-317, default flipped on by
 * TASK-321). On unless `CONTROL_LEASES_ENABLED` is set to something other
 * than `true` / `1` — `CONTROL_LEASES_ENABLED=false` turns it off. On: the
 * lease routes under `/api/robots/:id/control-lease` answer and the sweeper
 * fences expired leases. Off: the GET answers `enabled:false` and both POSTs
 * 404 `control_leases_disabled`.
 *
 * Read per call (not a startup constant), so tests and the routes see the
 * current environment. Enforcement is the robot agent's separate opt-in flag,
 * `CONTROL_LEASE_REQUIRED` (default off).
 */
export function controlLeasesEnabled(): boolean {
  return readBoolFlag('CONTROL_LEASES_ENABLED', true);
}

/**
 * Anonymous self-service signup through `POST /api/auth/register` (TASK-369).
 *
 * With auth on, an open register endpoint lets anyone on the network create an
 * account, so it is closed unless the operator opts in with
 * `ALLOW_SELF_REGISTRATION=true`. Under multi-tenancy it is always closed:
 * a self-registered user would have no tenant (TASK-162), and accounts are
 * added through the Team page or organization onboarding instead. With
 * `AUTH_DISABLED=true` (local dev) it stays open, as it always has been.
 *
 * Read per call, so tests and the routes see the current environment.
 */
export function selfRegistrationEnabled(): boolean {
  if (MULTI_TENANCY_ENABLED) return false;
  if (process.env.AUTH_DISABLED === 'true') return true;
  return readBoolFlag('ALLOW_SELF_REGISTRATION', false);
}

/**
 * Whether a browser has to sign in before it can use the API (TASK-483).
 *
 * False only under `AUTH_DISABLED=true`, where every request without a service
 * token runs as the one shared anonymous user. The app reads this before it
 * has any session, to go straight into the requested page instead of showing
 * a sign-in form that no credentials exist for. It says nothing a caller could
 * not learn by calling any protected route without a token.
 *
 * Read per call, so tests see the current environment.
 */
export function signInRequired(): boolean {
  return process.env.AUTH_DISABLED !== 'true';
}

/** How many storage nodes this server has (TASK-514); set by `StorageNodeService.configure`. */
let storageNodeCount = 0;

export function setStorageNodeCount(count: number): void {
  storageNodeCount = count;
}

/**
 * At least one storage node (a GPU box whose datasets stay on its disk) is
 * configured, so the app offers its page. Who may open it is the app's call:
 * with multi-tenancy on, a super-admin only, as on the server.
 */
export function storageNodesConfigured(): boolean {
  return storageNodeCount > 0;
}

/**
 * Snapshot of every feature flag — exposed via /api/config/features so
 * the frontend can decide which UI to render before login.
 */
export function getFeatureFlags(): Record<string, boolean> {
  return {
    multiTenancyEnabled: MULTI_TENANCY_ENABLED,
    controlLeasesEnabled: controlLeasesEnabled(),
    selfRegistrationEnabled: selfRegistrationEnabled(),
    signInRequired: signInRequired(),
    natsEnabled: process.env.NATS_URL !== undefined,
    rustfsEnabled: process.env.RUSTFS_ENDPOINT !== undefined,
    storageNodesConfigured: storageNodesConfigured(),
  };
}
