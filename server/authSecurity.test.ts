import type { Request, Response } from 'express';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

let issueSessionToken: typeof import('./authSecurity.ts').issueSessionToken;
let authenticateApiRequest: typeof import('./authSecurity.ts').authenticateApiRequest;
let createRateLimiter: typeof import('./authSecurity.ts').createRateLimiter;

beforeAll(async () => {
  process.env.SESSION_SECRET = 'vitest-nyxo-session-secret-0123456789abcdef';
  process.env.VERCEL = '1';
  const mod = await import('./authSecurity.ts');
  issueSessionToken = mod.issueSessionToken;
  authenticateApiRequest = mod.authenticateApiRequest;
  createRateLimiter = mod.createRateLimiter;
});

afterEach(() => {
  vi.useRealTimers();
});

function createMockRequest(headers: Record<string, string> = {}, ip = '198.51.100.10'): Request {
  const normalized: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    normalized[k.toLowerCase()] = v;
  }
  return {
    headers: normalized,
    ip,
    socket: { remoteAddress: ip },
  } as unknown as Request;
}

describe('issueSessionToken / authenticateApiRequest', () => {
  it('accepts a valid signed session token', () => {
    const token = issueSessionToken({
      uid: 'user_123',
      username: 'alice',
      role: 'user',
      deviceId: 'dev_abcdef123456',
      epoch: 1,
    });
    const req = createMockRequest({ authorization: `Bearer ${token}` });
    const ctx = authenticateApiRequest(req);
    expect(ctx).toEqual({
      uid: 'user_123',
      username: 'alice',
      role: 'user',
      deviceId: 'dev_abcdef123456',
    });
  });

  it('rejects a tampered session token', () => {
    const token = issueSessionToken({
      uid: 'user_123',
      username: 'alice',
      role: 'user',
      deviceId: 'dev_abcdef123456',
      epoch: 1,
    });
    const [, sig] = token.split('.');
    const forgedPayload = Buffer.from(
      JSON.stringify({
        uid: 'user_123',
        username: 'alice',
        role: 'admin',
        deviceId: 'dev_abcdef123456',
        epoch: 1,
        exp: Date.now() + 60_000,
      }),
      'utf8'
    ).toString('base64url');
    const tampered = `${forgedPayload}.${sig}`;
    const req = createMockRequest({ authorization: `Bearer ${tampered}` });
    expect(authenticateApiRequest(req)).toBeNull();
  });

  it('rejects an expired session token', () => {
    vi.useFakeTimers();
    const baseTime = new Date('2026-01-01T00:00:00Z');
    vi.setSystemTime(baseTime);

    const token = issueSessionToken({
      uid: 'user_123',
      username: 'alice',
      role: 'user',
      deviceId: 'dev_abcdef123456',
      epoch: 1,
    });

    vi.setSystemTime(new Date(baseTime.getTime() + 13 * 60 * 60 * 1000));
    const req = createMockRequest({ authorization: `Bearer ${token}` });
    expect(authenticateApiRequest(req)).toBeNull();
  });
});

describe('createRateLimiter', () => {
  it('allows 12 requests within a minute and rejects the 13th request', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));

    const limiter = createRateLimiter({
      name: `test_limiter_${Date.now()}`,
      windowMs: 60_000,
      maxRequests: 12,
      blockDurationMs: 60_000,
    });

    for (let i = 0; i < 12; i++) {
      const req = createMockRequest({}, '203.0.113.42');
      const status = vi.fn().mockReturnThis();
      const json = vi.fn().mockReturnThis();
      const setHeader = vi.fn();
      const next = vi.fn();
      const res = { status, json, setHeader } as unknown as Response;

      limiter(req, res, next);
      expect(next).toHaveBeenCalledTimes(1);
      expect(status).not.toHaveBeenCalled();
    }

    const req13 = createMockRequest({}, '203.0.113.42');
    const status13 = vi.fn().mockReturnThis();
    const json13 = vi.fn().mockReturnThis();
    const setHeader13 = vi.fn();
    const next13 = vi.fn();
    const res13 = { status: status13, json: json13, setHeader: setHeader13 } as unknown as Response;

    limiter(req13, res13, next13);
    expect(next13).not.toHaveBeenCalled();
    expect(status13).toHaveBeenCalledWith(429);
    expect(setHeader13).toHaveBeenCalledWith('Retry-After', expect.any(String));
  });
});

describe('POST /api/auth/refresh', () => {
  it('re-issues nyxo_device_cert cookie for a valid session and returns 401 requiresAuth when invalid', async () => {
    const http = await import('node:http');
    const { createApiApp } = await import('./app.ts');
    const app = createApiApp();
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const token = issueSessionToken({
        uid: 'user_refresh_1',
        username: 'refresher',
        role: 'user',
        deviceId: 'dev_refresh_123456',
        epoch: 1,
      });

      const okRes = await fetch(`http://127.0.0.1:${port}/api/auth/refresh`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'X-Requested-With': 'NYXO',
        },
      });
      expect(okRes.status).toBe(200);
      const setCookie = okRes.headers.get('set-cookie') || '';
      expect(setCookie).toContain('nyxo_device_cert=');
      expect(setCookie).toContain('HttpOnly');
      const okJson = await okRes.json();
      expect(okJson.ok).toBe(true);
      expect(typeof okJson.sessionToken).toBe('string');

      const unauthRes = await fetch(`http://127.0.0.1:${port}/api/auth/refresh`, {
        method: 'POST',
        headers: {
          'X-Requested-With': 'NYXO',
        },
      });
      expect(unauthRes.status).toBe(401);
      const unauthJson = await unauthRes.json();
      expect(unauthJson.requiresAuth).toBe(true);

      // Cookie issued by /api/auth/refresh also authenticates stream/subtitle routes and subsequent refresh calls
      const cookiePair = setCookie.split(';')[0];
      expect(cookiePair).toContain('nyxo_device_cert=');

      const cookieRefreshRes = await fetch(`http://127.0.0.1:${port}/api/auth/refresh`, {
        method: 'POST',
        headers: {
          Cookie: cookiePair,
          'X-Requested-With': 'NYXO',
        },
      });
      expect(cookieRefreshRes.status).toBe(200);

      const streamAuthCheckRes = await fetch(`http://127.0.0.1:${port}/api/stream/hls?url=invalid`, {
        headers: {
          Cookie: cookiePair,
        },
      });
      expect(streamAuthCheckRes.status).toBe(400);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
