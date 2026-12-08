import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  apiFetch,
  clearApiSessionToken,
  getSessionStatus,
  isSessionExpired,
  markSessionExpired,
  refreshActiveSession,
  setApiSessionToken,
  verifyCandidateSessionToken,
} from './apiClient';

describe('apiClient 401 / requiresAuth interception & session refresh', () => {
  beforeEach(() => {
    clearApiSessionToken();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    clearApiSessionToken();
  });

  it('intercepts 401 on media requests, marks session expired, and strips raw server error strings', async () => {
    setApiSessionToken('token_abc');
    expect(getSessionStatus()).toBe('active');

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: 'الجلسة غير مفعلة أو الجهاز غير موثوق',
            requiresAuth: true,
          }),
          { status: 401, headers: { 'Content-Type': 'application/json' } }
        )
      )
    );

    const res = await apiFetch('/api/media/find-sources', { method: 'POST' });
    const body = await res.json();

    expect(res.status).toBe(401);
    expect(isSessionExpired()).toBe(true);
    expect(getSessionStatus()).toBe('expired');
    expect(body).toEqual({ sessionExpired: true, requiresAuth: true });
    expect(body.error).toBeUndefined();
  });

  it('intercepts any response containing requiresAuth: true even on non-401 status', async () => {
    setApiSessionToken('token_abc');

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: 'RAW_SERVER_TEXT',
            requiresAuth: true,
          }),
          { status: 403, headers: { 'Content-Type': 'application/json' } }
        )
      )
    );

    const res = await apiFetch('/api/media/subtitles', { method: 'POST' });
    const body = await res.json();

    expect(res.status).toBe(401);
    expect(isSessionExpired()).toBe(true);
    expect(body).toEqual({ sessionExpired: true, requiresAuth: true });
    expect(JSON.stringify(body)).not.toContain('RAW_SERVER_TEXT');
  });

  it('does not mark active session expired on /api/auth/session handshake 401', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ authenticated: false }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        })
      )
    );

    const res = await apiFetch('/api/auth/session', { method: 'POST' });
    expect(res.status).toBe(401);
    expect(isSessionExpired()).toBe(false);
    expect(getSessionStatus()).toBe('signed_out');
  });

  it('refreshActiveSession updates session token on 200 and returns expired on 401', async () => {
    setApiSessionToken('initial_token');
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              ok: true,
              sessionToken: 'refreshed_token',
              expiresInMs: 3600_000,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              error: 'الجلسة غير مفعلة',
              requiresAuth: true,
            }),
            { status: 401, headers: { 'Content-Type': 'application/json' } }
          )
        )
    );

    expect(await refreshActiveSession({ force: true })).toBe('ok');
    expect(getSessionStatus()).toBe('active');

    expect(await refreshActiveSession({ force: true })).toBe('expired');
    expect(getSessionStatus()).toBe('expired');
  });

  it('verifyCandidateSessionToken leaves expired state intact when refresh returns 401 and returns refreshed token on 200', async () => {
    markSessionExpired();
    expect(getSessionStatus()).toBe('expired');

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ requiresAuth: true }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          })
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              ok: true,
              sessionToken: 'verified_refresh_token',
              expiresInMs: 3600_000,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        )
    );

    const failOutcome = await verifyCandidateSessionToken('candidate_1');
    expect(failOutcome).toEqual({ ok: false });
    expect(getSessionStatus()).toBe('expired');

    const okOutcome = await verifyCandidateSessionToken('candidate_2');
    expect(okOutcome).toEqual({
      ok: true,
      sessionToken: 'verified_refresh_token',
      expiresInMs: 3600_000,
    });
  });
});
