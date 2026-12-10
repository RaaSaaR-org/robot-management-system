---
id: "TASK-518"
aliases: []
title: "A session without a token no longer hides the sign-in form"
slug: "a-session-without-a-token-no-longer-hides-the-sign-in-form"
status: "review"              # backlog | todo | in-progress | review | done | cancelled
priority: 2                   # 1=critical, 2=high, 3=medium, 4=low
owner: "claude"
projects: []
customers: []
tags: ["core", "auth", "app"]
sprint: ""
parent: ""
depends_on: []
spe: 2
effort: "medium"
due_date: ""
created: "2026-12-09"
updated: "2026-12-09"
---

# A session without a token no longer hides the sign-in form

## Description

A browser that remembers a signed-in user but holds no access token stays in the app shell forever on a server that
requires sign-in: every page fails with "No authentication token provided" and the sign-in form never appears. The
app should drop such a session once the server has said that sign-in is required, outside the dev server and the
static demo build (which sign in their bundled user without a token on purpose).

## Details

### Current state

- `app/src/features/auth/store/authStore.ts` `initialize()`, branch "no access token": a persisted user
  (`isAuthenticated: true`, kept by the `AuthStore` persist partialize) is left as it is when the server requires
  sign-in, because the dev server and the static demo build sign in their bundled `MOCK_USER` without a token.
- Two ways such a session reaches a production build:
  1. The same origin served the Vite dev server before (seen 2026-12-09 on an on-prem Pi: `neodem-app` ran
     `vite` with `AUTH_DISABLED=false`; the browser kept `Dev Admin` / `dev-user-001` after the switch to a
     production build).
  2. The 401 interceptor in `app/src/api/client.ts` clears the tokens when there is no refresh token, or
     `refreshAccessToken` clears them when the refresh token is refused, but the auth store keeps the user; after a
     reload, `initialize()` finds no token and keeps the session.
- Result in both cases: shell with the remembered user, every request 401, no way to the sign-in form except
  "Sign out" in the user menu.

### Frontend

- `initialize()`, no-token branch, after `serverNeedsNoSignIn()` returned false: when there was a remembered user,
  the feature snapshot is loaded and says `signInRequired === true`, and the build is neither `import.meta.env.DEV`
  nor `VITE_DEMO_MODE === 'true'`, reset `user`, `isAuthenticated` and `mustChangePassword`. The route guard then
  shows the sign-in form.
- A snapshot that did not arrive (server unreachable, throttled) says nothing: the session stays, as before
  (TASK-482 behaviour).
- Dev server and static demo build: unchanged.

### Key files

- `app/src/features/auth/store/authStore.ts`
- `app/src/features/auth/store/__tests__/authStore.initialize.test.ts`

## Acceptance Criteria

- [x] Production build, server requires sign-in, remembered user without a token: `initialize()` ends signed out
      and initialized, without calling `/auth/me`.
- [x] Dev build (`DEV=true`): the remembered bundled user stays.
- [x] Static demo build (`VITE_DEMO_MODE=true`): the remembered user stays.
- [x] Feature snapshot never arrives: the remembered user stays.
- [x] Existing auth tests unchanged and green; `npx tsc` clean.

## Test Strategy

- Unit: `npx vitest run src/features/auth` (new describe block "initialize on a server that requires sign-in, for a
  remembered user with no token"; the first case fails without the change).
- Manual: serve a production build (`vite build && vite preview`) against a server with `AUTH_DISABLED=false`, put
  `{"state":{"user":{...},"isAuthenticated":true},"version":0}` into `localStorage.AuthStore` without
  `access_token`, reload: the sign-in form shows.

## Notes

- 2026-12-09: verified on an on-prem Pi (production build behind `vite preview`): the stale `Dev Admin` session now
  lands on `/login`. 68 auth tests green, `tsc --noEmit` clean (run on the Pi checkout with the patch applied).
