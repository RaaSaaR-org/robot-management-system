/**
 * @file useFeatures.test.ts
 * @description Tests for the useFeatures hook and useFeaturesStore
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor, cleanup } from '@testing-library/react';

vi.mock('@/api', () => ({
  apiClient: {
    get: vi.fn(),
  },
}));

import { apiClient } from '@/api';
import { useFeatures, useFeaturesStore } from '../useFeatures';

const DEFAULT_FLAGS = {
  multiTenancyEnabled: false,
  selfRegistrationEnabled: false,
  signInRequired: true,
  natsEnabled: false,
  rustfsEnabled: false,
  storageNodesConfigured: false,
};

const ENABLED_FLAGS = {
  multiTenancyEnabled: true,
  selfRegistrationEnabled: false,
  signInRequired: true,
  natsEnabled: true,
  rustfsEnabled: false,
  storageNodesConfigured: true,
};

const mockGet = apiClient.get as unknown as ReturnType<typeof vi.fn>;

describe('useFeaturesStore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useFeaturesStore.setState({
      flags: DEFAULT_FLAGS,
      loaded: false,
      loading: false,
      error: null,
    });
  });

  it('starts with default (safe disabled) flags', () => {
    const state = useFeaturesStore.getState();
    expect(state.flags).toEqual(DEFAULT_FLAGS);
    expect(state.loaded).toBe(false);
    expect(state.loading).toBe(false);
    expect(state.error).toBeNull();
  });

  it('fetch() loads flags from the API and marks loaded', async () => {
    mockGet.mockResolvedValueOnce({ data: ENABLED_FLAGS });

    await act(async () => {
      await useFeaturesStore.getState().fetch();
    });

    const state = useFeaturesStore.getState();
    expect(mockGet).toHaveBeenCalledWith('/config/features');
    expect(state.flags).toEqual(ENABLED_FLAGS);
    expect(state.loaded).toBe(true);
    expect(state.loading).toBe(false);
    expect(state.error).toBeNull();
  });

  it('fetch() records an error and keeps default flags on failure', async () => {
    mockGet.mockRejectedValueOnce(new Error('network down'));

    await act(async () => {
      await useFeaturesStore.getState().fetch();
    });

    const state = useFeaturesStore.getState();
    expect(state.error).toBe('network down');
    expect(state.loading).toBe(false);
    expect(state.loaded).toBe(false);
    expect(state.flags).toEqual(DEFAULT_FLAGS);
  });

  it('fetch() uses a fallback message for non-Error rejections', async () => {
    mockGet.mockRejectedValueOnce('boom');

    await act(async () => {
      await useFeaturesStore.getState().fetch();
    });

    expect(useFeaturesStore.getState().error).toBe('Failed to load feature flags');
  });

  it('dedupes when already loaded', async () => {
    useFeaturesStore.setState({ loaded: true });
    await act(async () => {
      await useFeaturesStore.getState().fetch();
    });
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('dedupes concurrent fetches while loading', async () => {
    let resolve!: (v: unknown) => void;
    mockGet.mockReturnValueOnce(
      new Promise((r) => {
        resolve = r;
      })
    );

    await act(async () => {
      const p1 = useFeaturesStore.getState().fetch();
      // second call should bail out immediately because loading === true
      const p2 = useFeaturesStore.getState().fetch();
      resolve({ data: ENABLED_FLAGS });
      await Promise.all([p1, p2]);
    });

    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(useFeaturesStore.getState().flags).toEqual(ENABLED_FLAGS);
  });
});

describe('signInRequired (TASK-483)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useFeaturesStore.setState({ flags: DEFAULT_FLAGS, loaded: false, loading: false, error: null });
  });

  it('defaults to required, and stays required when an older server omits it', async () => {
    expect(useFeaturesStore.getState().flags.signInRequired).toBe(true);
    mockGet.mockResolvedValueOnce({ data: { multiTenancyEnabled: true } });

    await useFeaturesStore.getState().fetch();

    expect(useFeaturesStore.getState().flags).toEqual({ ...DEFAULT_FLAGS, multiTenancyEnabled: true });
  });

  it('takes "not required" from the server', async () => {
    mockGet.mockResolvedValueOnce({ data: { ...DEFAULT_FLAGS, signInRequired: false } });

    await useFeaturesStore.getState().fetch();

    expect(useFeaturesStore.getState().flags.signInRequired).toBe(false);
  });

  it('a second caller waits for the request under way instead of returning early', async () => {
    let resolve!: (v: unknown) => void;
    mockGet.mockReturnValueOnce(new Promise((r) => { resolve = r; }));

    void useFeaturesStore.getState().fetch();
    let settled = false;
    const second = useFeaturesStore.getState().fetch().then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);

    resolve({ data: { ...DEFAULT_FLAGS, signInRequired: false } });
    await second;
    expect(useFeaturesStore.getState().flags.signInRequired).toBe(false);
    expect(mockGet).toHaveBeenCalledTimes(1);
  });
});

describe('useFeatures hook', () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    useFeaturesStore.setState({
      flags: DEFAULT_FLAGS,
      loaded: false,
      loading: false,
      error: null,
    });
  });

  it('fetches flags on first render and returns them', async () => {
    mockGet.mockResolvedValueOnce({ data: ENABLED_FLAGS });

    const { result } = renderHook(() => useFeatures());

    // initial render returns defaults
    expect(result.current).toEqual(DEFAULT_FLAGS);

    await waitFor(() => {
      expect(result.current).toEqual(ENABLED_FLAGS);
    });
    expect(mockGet).toHaveBeenCalledTimes(1);
  });

  it('does not re-fetch when flags are already loaded', async () => {
    useFeaturesStore.setState({ flags: ENABLED_FLAGS, loaded: true });

    const { result } = renderHook(() => useFeatures());
    expect(result.current).toEqual(ENABLED_FLAGS);

    // give the effect a tick
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('paces outage retries across consumers and recovers when the server returns', async () => {
    vi.useFakeTimers();
    mockGet.mockRejectedValue(new Error('network down'));

    const first = renderHook(() => useFeatures());
    const second = renderHook(() => useFeatures());
    await act(async () => {});

    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(first.result.current).toEqual(DEFAULT_FLAGS);
    expect(second.result.current).toEqual(DEFAULT_FLAGS);

    await act(async () => { await vi.advanceTimersByTimeAsync(4_999); });
    expect(mockGet).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(mockGet).toHaveBeenCalledTimes(2);
    expect(first.result.current).toEqual(DEFAULT_FLAGS);

    mockGet.mockResolvedValue({ data: ENABLED_FLAGS });
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(mockGet).toHaveBeenCalledTimes(3);
    expect(first.result.current).toEqual(ENABLED_FLAGS);
    expect(second.result.current).toEqual(ENABLED_FLAGS);
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(mockGet).toHaveBeenCalledTimes(3);
  });

  it.each(['network down', ''])('cancels an outage retry on unmount (error: %j)', async (message) => {
    vi.useFakeTimers();
    mockGet.mockRejectedValue(new Error(message));
    const { unmount } = renderHook(() => useFeatures());
    await act(async () => {});
    expect(mockGet).toHaveBeenCalledTimes(1);

    unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(mockGet).toHaveBeenCalledTimes(1);
  });
});
