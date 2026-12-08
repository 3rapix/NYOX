import http from 'node:http';
import { beforeAll, describe, expect, it } from 'vitest';

let streamAllowlist: typeof import('./streamAllowlist.ts');
let authSecurity: typeof import('./authSecurity.ts');
let createApiApp: typeof import('./app.ts').createApiApp;

beforeAll(async () => {
  process.env.SESSION_SECRET = 'vitest-nyxo-session-secret-0123456789abcdef';
  process.env.VERCEL = '1';
  streamAllowlist = await import('./streamAllowlist.ts');
  authSecurity = await import('./authSecurity.ts');
  ({ createApiApp } = await import('./app.ts'));
});

describe('streamAllowlist URL & host validation', () => {
  it('allows known find-sources CDN hosts including ss-cf.earn-5.workers.dev and planetaryodyssey.xyz', () => {
    expect(streamAllowlist.isAllowedStreamUpstream('ss-cf.earn-5.workers.dev')).toBe(true);
    expect(streamAllowlist.isAllowedStreamUpstream('planetaryodyssey.xyz')).toBe(true);
    expect(streamAllowlist.isAllowedStreamUpstream('edge1.planetaryodyssey.xyz')).toBe(true);
    expect(streamAllowlist.isAllowedStreamUpstream('vidproxy.earn-1.workers.dev')).toBe(true);
    expect(streamAllowlist.isAllowedStreamUpstream('vd123.okcdn.ru')).toBe(true);
    expect(streamAllowlist.isAllowedStreamUpstream('vod.dmcdn.net')).toBe(true);
    expect(streamAllowlist.isAllowedStreamUpstream('ia800100.us.archive.org')).toBe(true);
  });

  it('rejects arbitrary hosts and untrusted workers.dev subdomains unless granted by find-sources', () => {
    expect(streamAllowlist.isAllowedStreamUpstream('evil.example.com')).toBe(false);
    expect(streamAllowlist.isAllowedStreamUpstream('attacker.workers.dev')).toBe(false);
    expect(streamAllowlist.isAllowedStreamUpstream('attacker.workers.dev', 'deadbeef'.repeat(3))).toBe(false);

    const proxied = streamAllowlist.buildStreamProxyUrl(
      'hls',
      'https://cdn-rotated-99.newprovider.net/hls/master.m3u8',
      'https://vidnest.fun/'
    );
    const parsed = new URL(proxied, 'http://127.0.0.1');
    const grant = parsed.searchParams.get('hg') || '';
    expect(grant).toMatch(/^[a-f0-9]{24}$/);
    expect(streamAllowlist.isAllowedStreamUpstream('cdn-rotated-99.newprovider.net', grant)).toBe(true);
    expect(streamAllowlist.isAllowedStreamUpstream('evil.example.com', grant)).toBe(false);
  });

  it('rejects non-http(s) schemes, explicit non-default ports, and private/internal addresses', () => {
    expect(streamAllowlist.parseSafeExternalHttpUrl('file:///etc/passwd')).toBeNull();
    expect(streamAllowlist.parseSafeExternalHttpUrl('ftp://ss-cf.earn-5.workers.dev/a.m3u8')).toBeNull();
    expect(streamAllowlist.parseSafeExternalHttpUrl('https://ss-cf.earn-5.workers.dev:8443/a.m3u8')).toBeNull();
    expect(streamAllowlist.parseSafeExternalHttpUrl('https://planetaryodyssey.xyz:80/a.m3u8')).toBeNull();
    expect(streamAllowlist.parseSafeExternalHttpUrl('http://127.0.0.1/a.m3u8')).toBeNull();
    expect(streamAllowlist.parseSafeExternalHttpUrl('http://localhost/a.m3u8')).toBeNull();
    expect(streamAllowlist.parseSafeExternalHttpUrl('http://169.254.169.254/latest/meta-data')).toBeNull();
    expect(streamAllowlist.parseSafeExternalHttpUrl('http://10.0.0.5/a.m3u8')).toBeNull();
    expect(streamAllowlist.parseSafeExternalHttpUrl('http://192.168.1.10/a.m3u8')).toBeNull();
    expect(streamAllowlist.parseSafeExternalHttpUrl('http://[::1]/a.m3u8')).toBeNull();
    expect(streamAllowlist.parseSafeExternalHttpUrl('http://2130706433/a.m3u8')).toBeNull();

    expect(streamAllowlist.parseSafeExternalHttpUrl('https://ss-cf.earn-5.workers.dev/hls/test.m3u8')).not.toBeNull();
    expect(streamAllowlist.parseSafeExternalHttpUrl('https://ss-cf.earn-5.workers.dev:443/hls/test.m3u8')).not.toBeNull();
  });
});

describe('/api/stream/* proxy allowlist & error responses', () => {
  it('returns 403 JSON naming the rejected host on disallowed upstream hosts and 400 JSON on disallowed ports', async () => {
    const app = createApiApp();
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const token = authSecurity.issueSessionToken({
      uid: 'test_user_1',
      username: 'tester',
      role: 'user',
      deviceId: 'dev_test_123456',
      epoch: 1,
    });

    try {
      const hlsRes = await fetch(
        `http://127.0.0.1:${port}/api/stream/hls?url=${encodeURIComponent('https://evil.example.com/hls/master.m3u8')}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      expect(hlsRes.status).toBe(403);
      expect(hlsRes.headers.get('content-type') || '').toContain('application/json');
      const hlsBody = await hlsRes.json();
      expect(hlsBody.rejectedHost).toBe('evil.example.com');
      expect(hlsBody.error).toContain('evil.example.com');

      const mp4Res = await fetch(
        `http://127.0.0.1:${port}/api/stream/mp4?url=${encodeURIComponent('https://rogue.workers.dev/video.mp4')}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      expect(mp4Res.status).toBe(403);
      expect(mp4Res.headers.get('content-type') || '').toContain('application/json');
      const mp4Body = await mp4Res.json();
      expect(mp4Body.rejectedHost).toBe('rogue.workers.dev');
      expect(mp4Body.error).toContain('rogue.workers.dev');

      const portRes = await fetch(
        `http://127.0.0.1:${port}/api/stream/hls?url=${encodeURIComponent('https://ss-cf.earn-5.workers.dev:8443/hls/a.m3u8')}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      expect(portRes.status).toBe(400);
      expect(portRes.headers.get('content-type') || '').toContain('application/json');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
