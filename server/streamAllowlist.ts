import crypto from 'node:crypto';

const STATIC_STREAM_UPSTREAM_HOSTS = [
  'ss-cf.earn-5.workers.dev',
  'planetaryodyssey.xyz',
  'vidproxy.earn-1.workers.dev',
  'vidproxy.earn-2.workers.dev',
  'vidproxy.earn-3.workers.dev',
  'vidzee.wtf',
  'vidnest.fun',
  'myseed.tv',
  'arabseed.show',
  'asd.homes',
  '2vcdn.skin',
  '2embed.cc',
  'megaplay.buzz',
  'bysezejataos.com',
  'ok.ru',
  'okcdn.ru',
  'mycdn.me',
  'vkuser.net',
  'dailymotion.com',
  'dmcdn.net',
  'archive.org',
  'hakunaymatata.com',
] as const;

const MAX_DYNAMIC_STREAM_HOSTS = 1000;
const dynamicStreamHosts = new Set<string>();
const FALLBACK_PROCESS_SECRET = crypto.randomBytes(32).toString('hex');

function getHostGrantSecret(): string {
  const envSecret = (process.env.SESSION_SECRET || '').trim();
  return envSecret || FALLBACK_PROCESS_SECRET;
}

export function normalizeUpstreamHost(host: string): string {
  return host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
}

export function parseSafeExternalHttpUrl(rawUrl: string): URL | null {
  let parsedUrl: URL | null = null;
  try {
    parsedUrl = new URL(rawUrl.split('#')[0].trim());
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(parsedUrl.protocol)) return null;
  if (parsedUrl.username || parsedUrl.password) return null;
  // Reject explicit non-default ports (URL normalizes default :80/:443 to '')
  if (parsedUrl.port) return null;

  const rawHost = normalizeUpstreamHost(parsedUrl.hostname);
  if (!rawHost) return null;

  // Reject single-integer decimal, hex, or octal IP obfuscations
  if (/^\d+$/.test(rawHost) || /^0x[0-9a-f]+$/i.test(rawHost) || /^0\d+\./.test(rawHost)) {
    return null;
  }

  // Strip IPv4-mapped IPv6 prefix ::ffff: (dotted or hex form) for uniform IPv4 checks
  let normalizedIpv4 = rawHost;
  const v4MappedDotted = rawHost.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (v4MappedDotted) {
    normalizedIpv4 = v4MappedDotted[1];
  } else {
    const v4MappedHex = rawHost.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
    if (v4MappedHex) {
      const hi = parseInt(v4MappedHex[1], 16);
      const lo = parseInt(v4MappedHex[2], 16);
      normalizedIpv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    }
  }

  const isIpv6Literal = rawHost.includes(':');
  const isPrivateHost =
    rawHost === 'localhost' ||
    rawHost === '::' ||
    rawHost === '::1' ||
    rawHost.startsWith('::ffff:') ||
    (isIpv6Literal &&
      (rawHost.startsWith('fc') ||
        rawHost.startsWith('fd') ||
        rawHost.startsWith('fe80:') ||
        rawHost.startsWith('fe80%') ||
        rawHost.startsWith('ff'))) ||
    normalizedIpv4 === '0.0.0.0' ||
    normalizedIpv4.startsWith('0.') ||
    normalizedIpv4.startsWith('127.') ||
    normalizedIpv4.startsWith('10.') ||
    normalizedIpv4.startsWith('192.168.') ||
    normalizedIpv4.startsWith('169.254.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(normalizedIpv4) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(normalizedIpv4) ||
    rawHost.endsWith('.internal') ||
    rawHost.endsWith('.local') ||
    rawHost.endsWith('.localhost');

  if (isPrivateHost) {
    return null;
  }
  return parsedUrl;
}

export function isStaticAllowedStreamHost(host: string): boolean {
  const normalized = normalizeUpstreamHost(host);
  if (!normalized) return false;
  return STATIC_STREAM_UPSTREAM_HOSTS.some(
    (entry) => normalized === entry || normalized.endsWith(`.${entry}`)
  );
}

export function signStreamHostGrant(host: string): string {
  const normalized = normalizeUpstreamHost(host);
  return crypto
    .createHmac('sha256', getHostGrantSecret())
    .update(`nyxo_stream_host:${normalized}`)
    .digest('hex')
    .slice(0, 24);
}

export function verifyStreamHostGrant(host: string, grant: string): boolean {
  const normalized = normalizeUpstreamHost(host);
  const trimmed = grant.trim();
  if (!normalized || !/^[a-f0-9]{24}$/i.test(trimmed)) return false;
  const expected = signStreamHostGrant(normalized);
  const a = Buffer.from(trimmed.toLowerCase(), 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function registerAllowedStreamUrl(rawUrl: string): string | null {
  const parsed = parseSafeExternalHttpUrl(rawUrl);
  if (!parsed) return null;
  const normalized = normalizeUpstreamHost(parsed.hostname);
  if (!normalized) return null;
  if (!isStaticAllowedStreamHost(normalized)) {
    if (dynamicStreamHosts.size >= MAX_DYNAMIC_STREAM_HOSTS) {
      const oldest = dynamicStreamHosts.values().next().value;
      if (oldest) dynamicStreamHosts.delete(oldest);
    }
    dynamicStreamHosts.add(normalized);
  }
  return normalized;
}

export function isAllowedStreamUpstream(host: string, hostGrant?: string): boolean {
  const normalized = normalizeUpstreamHost(host);
  if (!normalized) return false;
  if (isStaticAllowedStreamHost(normalized)) return true;
  if (dynamicStreamHosts.has(normalized)) return true;
  if (hostGrant && verifyStreamHostGrant(normalized, hostGrant)) return true;
  return false;
}

export function buildStreamProxyUrl(
  kind: 'hls' | 'mp4',
  upstreamUrl: string,
  refererUrl = 'none',
  omitUa = false
): string {
  const host = registerAllowedStreamUrl(upstreamUrl);
  let base = `/api/stream/${kind}?url=${encodeURIComponent(upstreamUrl)}&ref=${
    refererUrl === 'none' ? 'none' : encodeURIComponent(refererUrl)
  }`;
  if (omitUa) {
    base += '&ua=none';
  }
  if (host && !isStaticAllowedStreamHost(host)) {
    return `${base}&hg=${encodeURIComponent(signStreamHostGrant(host))}`;
  }
  return base;
}

export function getAllowedStreamHostsSnapshot(): string[] {
  return [...STATIC_STREAM_UPSTREAM_HOSTS, ...dynamicStreamHosts];
}
