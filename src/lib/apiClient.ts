const DEVICE_ID_STORAGE_KEY = 'nyxo_device_id';

// Session bearer token kept strictly in React/JS memory (never written to localStorage)
let inMemorySessionToken = '';

export function setApiSessionToken(token: string): void {
  inMemorySessionToken = token || '';
}

export function clearApiSessionToken(): void {
  inMemorySessionToken = '';
}

export function hasApiSessionToken(): boolean {
  return Boolean(inMemorySessionToken);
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

export async function apiFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers || undefined);
  headers.set('X-Requested-With', 'NYXO');
  if (inMemorySessionToken && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${inMemorySessionToken}`);
  }
  return fetch(input, {
    ...init,
    headers,
    credentials: 'same-origin',
  });
}

export async function reportTelemetryEvent(params: {
  eventType: 'search_miss' | 'source_error' | 'watching';
  summary: string;
  detail?: string;
  watchingTitle?: string;
  watchingMeta?: string;
}): Promise<void> {
  if (!inMemorySessionToken) return;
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
