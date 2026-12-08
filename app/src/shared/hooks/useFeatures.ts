/**
 * @file useFeatures.ts
 * @description Fetches the server's feature-flag snapshot from
 * `/api/config/features` (public, no auth) and caches it in a Zustand
 * store so the whole app can feature-gate UI synchronously. Mirrors the
 * server-side pattern from TASK-155: multi-tenancy, NATS, and RustFS are
 * opt-in, and the UI should render "disabled" states without probing
 * each feature individually.
 * @feature shared
 */

import { useEffect } from 'react';
import { create } from 'zustand';
import { apiClient } from '@/api';

export interface FeatureFlags {
  multiTenancyEnabled: boolean;
  /** Anonymous signup on /register is open (TASK-369: closed by default with auth on). */
  selfRegistrationEnabled: boolean;
  /**
   * A browser has to sign in before it can use the API. False only on a server
   * running without authentication, where everyone is the same shared user and
   * the app opens without a sign-in form (TASK-483).
   */
  signInRequired: boolean;
  natsEnabled: boolean;
  rustfsEnabled: boolean;
  /**
   * The server has at least one storage node (a GPU box whose datasets stay
   * on its disk, TASK-514), so its page is worth offering. With multi-tenancy
   * on, only a super-admin may open it.
   */
  storageNodesConfigured: boolean;
}

interface FeaturesState {
  flags: FeatureFlags;
  loaded: boolean;
  loading: boolean;
  error: string | null;
  fetch: () => Promise<void>;
}

const DEFAULT_FLAGS: FeatureFlags = {
  multiTenancyEnabled: false,
  selfRegistrationEnabled: false,
  // Safe default: until the server says otherwise, a session is needed.
  signInRequired: true,
  natsEnabled: false,
  rustfsEnabled: false,
  storageNodesConfigured: false,
};

// One request at a time. A second caller joins it instead of returning early,
// so "await fetch()" always means "the flags are settled" (TASK-483: the auth
// store waits on this before deciding whether a sign-in form is needed).
let inFlight: Promise<void> | null = null;

export const useFeaturesStore = create<FeaturesState>((set, get) => ({
  flags: DEFAULT_FLAGS,
  loaded: false,
  loading: false,
  error: null,

  fetch() {
    // Guard against duplicate fetches during strict-mode double-mount
    if (get().loaded) return Promise.resolve();
    if (inFlight) return inFlight;
    set({ loading: true, error: null });
    inFlight = (async () => {
      try {
        const response = await apiClient.get<Partial<FeatureFlags>>('/config/features');
        // Over the defaults: a server that predates a flag leaves it at its
        // safe value instead of `undefined`.
        set({ flags: { ...DEFAULT_FLAGS, ...response.data }, loaded: true, loading: false });
      } catch (err) {
        set({
          error: err instanceof Error ? err.message : 'Failed to load feature flags',
          loading: false,
          // Keep DEFAULT_FLAGS so the UI stays in its safe "disabled" state.
        });
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  },
}));

/**
 * Hook that lazily fetches feature flags on first render and returns them.
 * Safe to call from multiple components — the store dedupes requests.
 */
export function useFeatures(): FeatureFlags {
  const flags = useFeaturesStore((s) => s.flags);
  const loaded = useFeaturesStore((s) => s.loaded);
  const loading = useFeaturesStore((s) => s.loading);
  const error = useFeaturesStore((s) => s.error);
  const fetch = useFeaturesStore((s) => s.fetch);

  useEffect(() => {
    if (loaded || loading) return;

    if (error !== null) {
      // A failed request flips loading back to false. Wait before retrying
      // so a backend outage cannot drive a render/request loop.
      const retry = setTimeout(() => void fetch(), 5_000);
      return () => clearTimeout(retry);
    }

    void fetch();
  }, [loaded, loading, error, fetch]);

  return flags;
}
