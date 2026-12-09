import { useSyncExternalStore } from 'react';

const DEVICE_ID_STORAGE_KEY = 'nyxo_device_id';
const DEFAULT_SESSION_TTL_MS = 12 * 60 * 60 * 1000;

export type SessionStatus = 'signed_out' | 'active' | 'expired';
export type SessionRefreshOutcome = 'ok' | 'expired' | 'network_error';

// Session bearer token & expiry kept strictly in JS memory (never written to localStorage)
let inMemorySessionToken = '';
let sessionExpiresAtMs = 0;
let lastRefreshSucceededAtMs = 0;
let sessionStatus: SessionStatus = 'signed_out';
let inflightRefreshPromise: Promise<SessionRefreshOutcome> | null = null;

const sessionListeners = new Set<() => void>();

function notifySessionListeners(): void {
  for (const listener of sessionListeners) {
    listener();
  }
}

export function subscribeSessionState(listener: () => void): () => void {
  sessionListeners.add(listener);
  return () => {
    sessionListeners.delete(listener);
  };
}

export function getSessionStatus(): SessionStatus {
  return sessionStatus;
}

export function useSessionStatus(): SessionStatus {
  return useSyncExternalStore(subscribeSessionState, getSessionStatus, getSessionStatus);
}

export function setApiSessionToken(token: string, expiresInMs = DEFAULT_SESSION_TTL_MS): void {
  inMemorySessionToken = token || '';
  if (inMemorySessionToken) {
    const ttl = Number.isFinite(expiresInMs) && expiresInMs > 0 ? expiresInMs : DEFAULT_SESSION_TTL_MS;
    sessionExpiresAtMs = Date.now() + ttl;
    lastRefreshSucceededAtMs = Date.now();
    sessionStatus = 'active';
  } else {
    sessionExpiresAtMs = 0;
    lastRefreshSucceededAtMs = 0;
    sessionStatus = 'signed_out';
  }
  notifySessionListeners();
}

export function clearApiSessionToken(): void {
  inMemorySessionToken = '';
  sessionExpiresAtMs = 0;
  lastRefreshSucceededAtMs = 0;
  sessionStatus = 'signed_out';
  notifySessionListeners();
}

export function markSessionExpired(): void {
  inMemorySessionToken = '';
  sessionExpiresAtMs = 0;
  lastRefreshSucceededAtMs = 0;
  if (sessionStatus !== 'expired') {
    sessionStatus = 'expired';
    notifySessionListeners();
  }
}

export function isSessionExpired(): boolean {
  return sessionStatus === 'expired';
}

export function hasApiSessionToken(): boolean {
  return Boolean(inMemorySessionToken) && (!sessionExpiresAtMs || Date.now() < sessionExpiresAtMs);
}

export function getOrCreateDeviceId(): string {
  try {
    const existing = window.localStorage.getItem(DEVICE_ID_STORAGE_KEY);
    if (existing && /^[a-zA-Z0-9_-]{8,96}$/.test(existing)) {
      return existing;
    }
    const bytes = new Uint8Array(16);
    window.crypto.getRandomValues(bytes);
    const created =
      'dev_' +
      Array.from(bytes)
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    window.localStorage.setItem(DEVICE_ID_STORAGE_KEY, created);
    return created;
  } catch {
    return `dev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  }
}

export function getDeviceLabel(): string {
  try {
    const ua = navigator.userAgent || '';
    let browser = 'Browser';
    if (/Edg\//i.test(ua)) browser = 'Edge';
    else if (/OPR\//i.test(ua)) browser = 'Opera';
    else if (/Chrome\//i.test(ua)) browser = 'Chrome';
    else if (/Firefox\//i.test(ua)) browser = 'Firefox';
    else if (/Safari\//i.test(ua)) browser = 'Safari';

    let os = 'Device';
    if (/iPhone|iPad/i.test(ua)) os = 'iOS';
    else if (/Android/i.test(ua)) os = 'Android';
    else if (/Windows/i.test(ua)) os = 'Windows';
    else if (/Mac OS/i.test(ua)) os = 'macOS';
    else if (/Linux/i.test(ua)) os = 'Linux';

    return `${browser} · ${os}`.slice(0, 100);
  } catch {
    return 'Web Browser';
  }
}

// A subtitle file that fails must not flip the whole app to session-expired. These paths still
// carry the bearer token and still report their own failure, they just never sign the app out.
const NON_FATAL_AUTH_PATHS = new Set([
  '/api/subtitles/vtt',
  '/api/subtitles/natural',
  '/api/subtitles/translated',
]);

const AUTH_HANDSHAKE_PATHS = new Set([
  '/api/auth/session',
  '/api/auth/register-request',
  '/api/auth/login-check',
  '/api/auth/otp/verify',
  '/api/auth/otp/resend',
  '/api/auth/logout',
  '/api/admin/pin-status',
  '/api/admin/setup-pin',
  '/api/admin/verify-pin',
]);

function extractRequestPathname(input: string): string {
  try {
    if (input.startsWith('/')) {
      return input.split('?')[0];
    }
    return new URL(input).pathname;
  } catch {
    return input.split('?')[0];
  }
}

export async function apiFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const pathname = extractRequestPathname(input);
  const isHandshake =
    AUTH_HANDSHAKE_PATHS.has(pathname) || NON_FATAL_AUTH_PATHS.has(pathname);

  if (!isHandshake && sessionStatus === 'expired') {
    return new Response(JSON.stringify({ sessionExpired: true, requiresAuth: true }), {
      status: 401,
      statusText: 'Unauthorized',
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const headers = new Headers(init.headers || undefined);
  headers.set('X-Requested-With', 'NYXO');
  if (inMemorySessionToken && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${inMemorySessionToken}`);
  }

  const res = await fetch(input, {
    ...init,
    headers,
    credentials: 'same-origin',
  });

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  let bodyRequiresAuth = false;
  if (contentType.includes('application/json')) {
    const parsed = await res
      .clone()
      .json()
      .catch(() => null);
    if (
      parsed &&
      typeof parsed === 'object' &&
      (parsed as { requiresAuth?: unknown }).requiresAuth === true
    ) {
      bodyRequiresAuth = true;
    }
  }

  if ((res.status === 401 && !isHandshake) || bodyRequiresAuth) {
    markSessionExpired();
    return new Response(JSON.stringify({ sessionExpired: true, requiresAuth: true }), {
      status: 401,
      statusText: 'Unauthorized',
      headers: { 'Content-Type': 'application/json' },
    });
  }

  return res;
}

export async function refreshActiveSession(options?: {
  force?: boolean;
}): Promise<SessionRefreshOutcome> {
  if (sessionStatus === 'expired') {
    return 'expired';
  }
  if (!options?.force && sessionStatus === 'active' && Date.now() - lastRefreshSucceededAtMs < 5000) {
    return 'ok';
  }
  if (inflightRefreshPromise) {
    return inflightRefreshPromise;
  }

  inflightRefreshPromise = (async (): Promise<SessionRefreshOutcome> => {
    try {
      const res = await apiFetch('/api/auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      if (res.status === 401) {
        return 'expired';
      }
      if (!res.ok) {
        return 'network_error';
      }
      const data = await res.json().catch(() => null);
      if (data?.requiresAuth || data?.sessionExpired) {
        markSessionExpired();
        return 'expired';
      }
      if (typeof data?.sessionToken === 'string' && data.sessionToken) {
        setApiSessionToken(
          data.sessionToken,
          typeof data.expiresInMs === 'number' ? data.expiresInMs : DEFAULT_SESSION_TTL_MS
        );
      } else {
        lastRefreshSucceededAtMs = Date.now();
      }
      return 'ok';
    } catch {
      return 'network_error';
    } finally {
      inflightRefreshPromise = null;
    }
  })();

  return inflightRefreshPromise;
}

export async function verifyCandidateSessionToken(candidateToken: string): Promise<{
  ok: boolean;
  sessionToken?: string;
  expiresInMs?: number;
}> {
  if (!candidateToken) {
    return { ok: false };
  }
  try {
    const res = await fetch('/api/auth/refresh', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'NYXO',
        Authorization: `Bearer ${candidateToken}`,
      },
    });
    if (!res.ok) {
      return { ok: false };
    }
    const data = await res.json().catch(() => null);
    if (!data || data.requiresAuth || data.sessionExpired || !data.ok) {
      return { ok: false };
    }
    return {
      ok: true,
      sessionToken:
        typeof data.sessionToken === 'string' && data.sessionToken
          ? data.sessionToken
          : candidateToken,
      expiresInMs:
        typeof data.expiresInMs === 'number' && data.expiresInMs > 0
          ? data.expiresInMs
          : DEFAULT_SESSION_TTL_MS,
    };
  } catch {
    return { ok: false };
  }
}

export async function reportTelemetryEvent(params: {
  eventType: 'search_miss' | 'source_error' | 'watching';
  summary: string;
  detail?: string;
  watchingTitle?: string;
  watchingMeta?: string;
}): Promise<void> {
  if (!inMemorySessionToken || sessionStatus !== 'active') return;
  try {
    await apiFetch('/api/telemetry/event', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    });
  } catch {
    // intentionally silent
  }
}
