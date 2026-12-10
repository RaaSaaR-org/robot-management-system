/**
 * @file authStore.initialize.test.ts
 * @description A session this browser already knows opens the shell without
 *              waiting for /auth/me, and survives /auth/me being throttled or
 *              down; only the server refusing it ends it (TASK-482). A
 *              remembered user without a token goes once the server says
 *              sign-in is required, outside dev and demo builds (TASK-518).
 * @feature auth
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const api = vi.hoisted(() => ({
  refresh: vi.fn(),
  getCurrentUser: vi.fn(),
  logout: vi.fn(() => Promise.resolve()),
}));
vi.mock('../../api/authApi', () => ({ authApi: api }));

import { tokenStorage, ApiRequestError } from '@/api/client';
import { useFeaturesStore } from '@/shared/hooks/useFeatures';
import { useAuthStore } from '../authStore';

const failure = (statusCode: number) =>
  new ApiRequestError({ code: 'X', message: `status ${statusCode}`, statusCode });

const KNOWN = { id: 'u1', name: 'Ada', role: 'owner' } as never;

function reset(session: 'known' | 'tokens-only' | 'none') {
  localStorage.clear();
  vi.clearAllMocks();
  if (session !== 'none') tokenStorage.setTokens('access', 'refresh');
  useAuthStore.setState({
    user: session === 'known' ? KNOWN : null,
    isAuthenticated: session === 'known',
    isInitialized: false,
    isLoading: false,
    mustChangePassword: false,
  });
}

describe('initialize with a session this browser already knows', () => {
  beforeEach(() => reset('known'));

  it('opens the shell at once, before /auth/me has answered', async () => {
    let answer: (user: unknown) => void = () => {};
    api.getCurrentUser.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));

    const done = useAuthStore.getState().initialize();

    // /me is still in flight — the shell is not waiting for it.
    expect(useAuthStore.getState().isInitialized).toBe(true);
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    expect(useAuthStore.getState().isLoading).toBe(false);

    answer({ id: 'u1', name: 'Ada Lovelace', role: 'owner' });
    await done;
    expect(useAuthStore.getState().user).toMatchObject({ name: 'Ada Lovelace' });
  });

  it.each([429, 503, 0])('keeps the session when /auth/me fails with %i', async (status) => {
    api.getCurrentUser.mockRejectedValue(failure(status));

    await useAuthStore.getState().initialize();

    const state = useAuthStore.getState();
    expect(state.isInitialized).toBe(true);
    expect(state.isAuthenticated).toBe(true);
    expect(state.user).toMatchObject({ id: 'u1' });
    expect(tokenStorage.getAccessToken()).toBe('access');
    // A throttled /me is not answered with more requests.
    expect(api.getCurrentUser).toHaveBeenCalledTimes(1);
    expect(api.refresh).not.toHaveBeenCalled();
  });

  it('ends the session when the server refuses it', async () => {
    api.getCurrentUser.mockRejectedValue(failure(401));
    api.refresh.mockRejectedValueOnce(failure(401));

    await useAuthStore.getState().initialize();

    const state = useAuthStore.getState();
    expect(state.isInitialized).toBe(true);
    expect(state.isAuthenticated).toBe(false);
    expect(state.user).toBeNull();
    expect(tokenStorage.getAccessToken()).toBeNull();
  });

  it('keeps the forced password change gate up from the first render', () => {
    useAuthStore.setState({ user: { id: 'u1', forcePasswordChange: true } as never });
    api.getCurrentUser.mockReturnValueOnce(new Promise(() => {}));

    void useAuthStore.getState().initialize();

    expect(useAuthStore.getState().mustChangePassword).toBe(true);
  });
});

describe('initialize with tokens but no known user', () => {
  beforeEach(() => reset('tokens-only'));

  it('waits for /auth/me, since there is nobody to show the shell for', async () => {
    let answer: (user: unknown) => void = () => {};
    api.getCurrentUser.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));

    const done = useAuthStore.getState().initialize();
    expect(useAuthStore.getState().isInitialized).toBe(false);
    expect(useAuthStore.getState().isLoading).toBe(true);

    answer({ id: 'u2', name: 'Grace', role: 'member' });
    await done;
    expect(useAuthStore.getState()).toMatchObject({ isInitialized: true, isAuthenticated: true, isLoading: false });
  });

  it('keeps the tokens when /auth/me stays throttled', async () => {
    api.getCurrentUser.mockRejectedValue(failure(429));
    api.refresh.mockRejectedValueOnce(failure(429));

    await useAuthStore.getState().initialize();

    expect(useAuthStore.getState()).toMatchObject({ isInitialized: true, isAuthenticated: false });
    expect(tokenStorage.getAccessToken()).toBe('access');
  });
});

describe('initialize signed out', () => {
  beforeEach(() => reset('none'));

  it('asks the server nothing', async () => {
    await useAuthStore.getState().initialize();
    expect(useAuthStore.getState().isInitialized).toBe(true);
    expect(api.getCurrentUser).not.toHaveBeenCalled();
  });
});

describe('initialize on a server that requires sign-in, for a remembered user with no token', () => {
  // A session carried over from the dev server's bundled user, or one whose
  // refresh token was refused: every request would fail on "No authentication
  // token provided" while the shell stays up (TASK-518).
  const STALE = { id: 'dev-user-001', name: 'Dev Admin', role: 'super-admin' } as never;

  function snapshot(signInRequired: boolean | null) {
    useFeaturesStore.setState({
      loaded: false,
      fetch: async () => {
        if (signInRequired === null) return; // the snapshot never arrives
        useFeaturesStore.setState((state) => ({
          loaded: true,
          flags: { ...state.flags, signInRequired },
        }));
      },
    } as never);
  }

  beforeEach(() => {
    reset('none');
    useAuthStore.setState({ user: STALE, isAuthenticated: true });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('drops the session in a production build, so the sign-in form shows', async () => {
    vi.stubEnv('DEV', false);
    snapshot(true);

    await useAuthStore.getState().initialize();

    expect(useAuthStore.getState()).toMatchObject({ isInitialized: true, isAuthenticated: false, user: null });
    expect(api.getCurrentUser).not.toHaveBeenCalled();
  });

  it('keeps it on the dev server, which signs its bundled user in without a token', async () => {
    vi.stubEnv('DEV', true);
    snapshot(true);

    await useAuthStore.getState().initialize();

    expect(useAuthStore.getState()).toMatchObject({ isInitialized: true, isAuthenticated: true, user: STALE });
  });

  it('keeps it in the static demo build', async () => {
    vi.stubEnv('DEV', false);
    vi.stubEnv('VITE_DEMO_MODE', 'true');
    snapshot(true);

    await useAuthStore.getState().initialize();

    expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: true, user: STALE });
  });

  it('keeps it while the server has not said whether sign-in is required', async () => {
    vi.stubEnv('DEV', false);
    snapshot(null);

    await useAuthStore.getState().initialize();

    expect(useAuthStore.getState()).toMatchObject({ isInitialized: true, isAuthenticated: true, user: STALE });
  });
});

describe('initialize on a server without sign-in, for a returning visitor with no token', () => {
  const SHARED = { id: 'anon', name: 'Dev User', role: 'owner' } as never;
  let answerFeatures: () => void = () => {};

  beforeEach(() => {
    reset('none');
    useAuthStore.setState({ user: SHARED, isAuthenticated: true });
    // The feature snapshot is in flight until the test lets it answer.
    const pending = new Promise<void>((resolve) => { answerFeatures = resolve; });
    useFeaturesStore.setState({
      loaded: false,
      fetch: async () => {
        await pending;
        useFeaturesStore.setState((state) => ({
          loaded: true,
          flags: { ...state.flags, signInRequired: false },
        }));
      },
    } as never);
  });

  it('opens the shell at once, before the server has said anything', async () => {
    let answerMe: (user: unknown) => void = () => {};
    api.getCurrentUser.mockReturnValueOnce(new Promise((resolve) => { answerMe = resolve; }));

    const done = useAuthStore.getState().initialize();

    expect(useAuthStore.getState()).toMatchObject({ isInitialized: true, isAuthenticated: true, isLoading: false });

    answerFeatures();
    await vi.waitFor(() => expect(api.getCurrentUser).toHaveBeenCalledOnce());
    // /me still in flight: no spinner state either.
    expect(useAuthStore.getState()).toMatchObject({ isInitialized: true, isLoading: false });

    answerMe({ id: 'anon', name: 'Shared User', role: 'owner' });
    await done;
    expect(useAuthStore.getState().user).toMatchObject({ name: 'Shared User' });
  });

  it.each([429, 503, 0])('keeps the remembered user when /auth/me fails with %i', async (status) => {
    api.getCurrentUser.mockRejectedValue(failure(status));
    answerFeatures();

    await useAuthStore.getState().initialize();

    expect(useAuthStore.getState()).toMatchObject({ isInitialized: true, isAuthenticated: true, user: SHARED });
  });

  it('a first visit still waits, and gets the retry screen when the server does not answer', async () => {
    useAuthStore.setState({ user: null, isAuthenticated: false });
    api.getCurrentUser.mockRejectedValue(failure(429));

    const done = useAuthStore.getState().initialize();
    expect(useAuthStore.getState().isInitialized).toBe(false);
    answerFeatures();
    await done;

    expect(useAuthStore.getState()).toMatchObject({ isInitialized: true, isAuthenticated: false, user: null });
  });
});
