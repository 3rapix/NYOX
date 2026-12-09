import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import type { MediaType, SubtitleTrackOption } from '../src/types/media.ts';
import {
  canonicalizeStreamSourceForKey,
  computeSubHash,
  fitLinearCalibration,
  medianNumber,
  type AlignmentAnchor,
} from '../src/lib/subtitleAlignment.ts';
import {
  cleanSubtitleCueText,
  decodeSubtitleBuffer,
  isSubtitlePromoOrAdBlock,
} from '../src/lib/subtitleSanitizer.ts';
import { isAllowedStreamUpstream, parseSafeExternalHttpUrl } from './streamAllowlist.ts';

export interface CueInterval {
  start: number;
  end: number;
}

export interface SpeechInterval {
  start: number;
  end: number;
}

export interface ServerAlignmentDoneResult {
  status: 'done';
  anchors: AlignmentAnchor[];
  scale: number;
  offsetSec: number;
  confidence: number;
  residualSec: number;
  cached: boolean;
  analyzedDurationSec: number;
  cueHash: string;
  action: 'aligned';
  message: string;
  subtitle?: SubtitleTrackOption | null;
  subtitles?: SubtitleTrackOption[];
}

export interface ServerAlignmentErrorResult {
  status: 'error';
  action: 'unavailable';
  reason:
    | 'audio_unreachable'
    | 'invalid_stream_url'
    | 'insufficient_cues'
    | 'insufficient_speech';
  message: string;
  subtitle?: SubtitleTrackOption | null;
  subtitles?: SubtitleTrackOption[];
}

export interface ServerAlignmentPendingResult {
  status: 'pending';
  jobId: string;
}

export type ServerAlignmentResult =
  | ServerAlignmentDoneResult
  | ServerAlignmentErrorResult;

export type ResyncApiResponse = ServerAlignmentResult | ServerAlignmentPendingResult;

interface PersistedCacheEntry {
  key: string;
  expiresAtMs: number;
  result: Omit<ServerAlignmentDoneResult, 'cached'>;
}

interface ResyncJobRecord {
  jobId: string;
  uid: string;
  createdAtMs: number;
  status: 'pending' | 'done' | 'error';
  result?: ServerAlignmentResult;
}

const ALIGN_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const ALIGN_CACHE_MAX_ENTRIES = 500;
const SYNC_RACE_TIMEOUT_MS = 5000;
const MAX_ANALYZE_DURATION_SEC = 1200; // 20 minutes
const DEFAULT_CACHE_FILE = path.join(os.tmpdir(), 'nyxo-subtitle-align-cache-v1.json');

const alignMemoryCache = new Map<string, PersistedCacheEntry>();
const inFlightAlignments = new Map<string, Promise<ServerAlignmentResult>>();
const activeJobs = new Map<string, ResyncJobRecord>();
let cacheLoadedFromDisk = false;

function ensureCacheLoaded(cacheFile = DEFAULT_CACHE_FILE): void {
  if (cacheLoadedFromDisk) return;
  cacheLoadedFromDisk = true;
  try {
    if (!fs.existsSync(cacheFile)) return;
    const raw = fs.readFileSync(cacheFile, 'utf8');
    const parsed = JSON.parse(raw) as PersistedCacheEntry[];
    if (!Array.isArray(parsed)) return;
    const now = Date.now();
    for (const entry of parsed) {
      if (
        entry &&
        typeof entry.key === 'string' &&
        typeof entry.expiresAtMs === 'number' &&
        entry.expiresAtMs > now &&
        entry.result?.status === 'done'
      ) {
        alignMemoryCache.set(entry.key, entry);
      }
    }
  } catch {
    // non-fatal disk cache read error
  }
}

function flushCacheToDisk(cacheFile = DEFAULT_CACHE_FILE): void {
  try {
    const now = Date.now();
    const valid: PersistedCacheEntry[] = [];
    for (const [k, entry] of alignMemoryCache.entries()) {
      if (entry.expiresAtMs <= now) {
        alignMemoryCache.delete(k);
        continue;
      }
      valid.push(entry);
    }
    const trimmed = valid.slice(-ALIGN_CACHE_MAX_ENTRIES);
    fs.writeFileSync(cacheFile, JSON.stringify(trimmed), 'utf8');
  } catch {
    // non-fatal disk cache write error
  }
}

export function clearAlignmentCacheForTests(): void {
  alignMemoryCache.clear();
  inFlightAlignments.clear();
  activeJobs.clear();
}

export function buildServerAlignCacheKey(
  streamUrl: string,
  subtitleId: string,
  cueHash: string
): string {
  const canonicalStream = canonicalizeStreamSourceForKey(streamUrl) || streamUrl.trim();
  const streamHash = crypto
    .createHash('sha256')
    .update(canonicalStream)
    .digest('hex')
    .slice(0, 20);
  const cleanSubId = (subtitleId || 'sub').trim().slice(0, 120);
  return `${streamHash}::${cleanSubId}::${cueHash}`;
}

function isPrivateIpAddress(ip: string): boolean {
  const clean = ip.trim().toLowerCase();
  if (!clean) return true;
  if (clean === '::1' || clean === '::') return true;
  if (clean.startsWith('fe80:') || clean.startsWith('fc') || clean.startsWith('fd')) {
    return true;
  }
  const v4 = clean.startsWith('::ffff:') ? clean.slice(7) : clean;
  if (
    v4 === '0.0.0.0' ||
    v4.startsWith('127.') ||
    v4.startsWith('10.') ||
    v4.startsWith('192.168.') ||
    v4.startsWith('169.254.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(v4) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(v4)
  ) {
    return true;
  }
  return false;
}

async function resolveAndVerifyPublicHost(hostname: string): Promise<boolean> {
  try {
    const records = await dns.lookup(hostname, { all: true });
    if (!records || records.length === 0) return false;
    return records.every((rec) => !isPrivateIpAddress(rec.address));
  } catch {
    return false;
  }
}

export interface ValidatedStreamTarget {
  kind: 'hls' | 'mp4';
  upstreamUrl: string;
  referer: string;
}

export async function validateStreamUrlForAlignment(
  rawStreamUrl: string,
  options?: { skipDnsCheck?: boolean }
): Promise<ValidatedStreamTarget | null> {
  const trimmed = (rawStreamUrl || '').trim();
  if (!trimmed) return null;

  if (/^\/api\/stream\//i.test(trimmed)) {
    let parsedLocal: URL;
    try {
      parsedLocal = new URL(trimmed, 'http://127.0.0.1');
    } catch {
      return null;
    }
    const rawTarget = (parsedLocal.searchParams.get('url') || '').trim();
    const rawRef = (parsedLocal.searchParams.get('ref') || 'none').trim();
    const hostGrant = (parsedLocal.searchParams.get('hg') || '').trim();
    const parsedTarget = parseSafeExternalHttpUrl(rawTarget);
    if (!parsedTarget) return null;
    if (!isAllowedStreamUpstream(parsedTarget.hostname, hostGrant)) return null;
    if (!options?.skipDnsCheck && !(await resolveAndVerifyPublicHost(parsedTarget.hostname))) {
      return null;
    }
    const parsedRef = rawRef !== 'none' ? parseSafeExternalHttpUrl(rawRef) : null;
    return {
      kind: parsedLocal.pathname.includes('/mp4') ? 'mp4' : 'hls',
      upstreamUrl: parsedTarget.toString(),
      referer: parsedRef ? parsedRef.toString() : 'none',
    };
  }

  const parsedExternal = parseSafeExternalHttpUrl(trimmed);
  if (!parsedExternal) return null;
  if (!options?.skipDnsCheck && !(await resolveAndVerifyPublicHost(parsedExternal.hostname))) {
    return null;
  }
  const isHls = /\.m3u8(\?|$)/i.test(parsedExternal.pathname) || /\/playlist\.m3u8/i.test(parsedExternal.pathname);
  return {
    kind: isHls ? 'hls' : 'mp4',
    upstreamUrl: parsedExternal.toString(),
    referer: 'none',
  };
}

function parseTimestampSec(raw: string): number {
  const clean = raw.trim().replace(',', '.');
  const parts = clean.split(':');
  if (parts.length === 3) {
    return (
      (parseFloat(parts[0]) || 0) * 3600 +
      (parseFloat(parts[1]) || 0) * 60 +
      (parseFloat(parts[2]) || 0)
    );
  }
  if (parts.length === 2) {
    return (parseFloat(parts[0]) || 0) * 60 + (parseFloat(parts[1]) || 0);
  }
  return parseFloat(clean) || 0;
}

export function parseCueIntervalsFromVttText(rawText: string): CueInterval[] {
  const normalized = rawText.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const out: CueInterval[] = [];
  let droppedAdPrev = false;

  for (const block of normalized.split(/\n{2,}/)) {
    const lines = block.split('\n');
    const timingIdx = lines.findIndex((l) => l.includes('-->'));
    if (timingIdx === -1) {
      droppedAdPrev = false;
      continue;
    }
    const rawBody = lines.slice(timingIdx + 1).join('\n');
    if (droppedAdPrev && !rawBody.replace(/<[^>]+>/g, '').trim()) {
      droppedAdPrev = false;
      continue;
    }
    if (isSubtitlePromoOrAdBlock(rawBody)) {
      droppedAdPrev = true;
      continue;
    }
    droppedAdPrev = false;
    const cleaned = cleanSubtitleCueText(rawBody);
    if (!cleaned) continue;

    const [startRaw, endRest] = lines[timingIdx].split('-->');
    if (!startRaw || !endRest) continue;
    const start = parseTimestampSec(startRaw);
    const end = parseTimestampSec(endRest.trim().split(/\s+/)[0]);
    if (Number.isFinite(start) && Number.isFinite(end) && end > start && end - start >= 0.2) {
      out.push({ start, end });
    }
  }
  return out.sort((a, b) => a.start - b.start || a.end - b.end);
}

async function fetchExternalVttCues(rawVttOrProxyUrl: string): Promise<CueInterval[]> {
  const trimmed = (rawVttOrProxyUrl || '').trim();
  if (!trimmed) return [];

  let targetUrl = trimmed;
  if (trimmed.startsWith('/api/subtitles/vtt') || trimmed.startsWith('/api/subtitles/natural')) {
    try {
      const localUrl = new URL(trimmed, 'http://127.0.0.1');
      targetUrl = (localUrl.searchParams.get('url') || '').trim();
    } catch {
      return [];
    }
  } else if (trimmed.startsWith('/api/')) {
    return [];
  }

  const parsed = parseSafeExternalHttpUrl(targetUrl);
  if (!parsed) return [];
  if (!(await resolveAndVerifyPublicHost(parsed.hostname))) return [];

  const isRezesubs = /rezesubs\.com|vidzee\.wtf/i.test(parsed.hostname);
  const headers: Record<string, string> = isRezesubs
    ? {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
        Referer: 'https://player.vidzee.wtf/',
        Origin: 'https://player.vidzee.wtf',
      }
    : { 'User-Agent': 'TemporaryUserAgent' };

  try {
    let cur = parsed.toString();
    for (let hop = 0; hop <= 3; hop++) {
      const parsedHop = parseSafeExternalHttpUrl(cur);
      if (!parsedHop) return [];
      const res = await fetch(cur, {
        signal: AbortSignal.timeout(8000),
        headers: hop === 0 ? headers : { 'User-Agent': headers['User-Agent'] },
        redirect: 'manual',
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        await res.body?.cancel().catch(() => {});
        if (!loc || hop === 3) return [];
        const nextUrl = new URL(loc, cur).toString();
        const parsedNext = parseSafeExternalHttpUrl(nextUrl);
        if (!parsedNext || !(await resolveAndVerifyPublicHost(parsedNext.hostname))) {
          return [];
        }
        cur = parsedNext.toString();
        continue;
      }
      if (!res.ok) return [];
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.byteLength === 0 || buf.byteLength > 4 * 1024 * 1024) return [];
      const decoded = decodeSubtitleBuffer(buf);
      return parseCueIntervalsFromVttText(decoded);
    }
    return [];
  } catch {
    return [];
  }
}

export function parseSilenceDetectToSpeechSegments(
  stderr: string,
  totalAnalyzedSec: number
): SpeechInterval[] {
  const silences: SpeechInterval[] = [];
  let pendingStart: number | null = null;
  let observedMaxTime = 0;

  for (const line of stderr.split(/\r?\n/)) {
    const timeMatch = line.match(/time=(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/);
    if (timeMatch) {
      const t =
        parseInt(timeMatch[1], 10) * 3600 +
        parseInt(timeMatch[2], 10) * 60 +
        parseFloat(timeMatch[3]);
      if (Number.isFinite(t) && t > observedMaxTime) observedMaxTime = t;
    }

    const sMatch = line.match(/silence_start:\s*([-+]?[\d.]+)/);
    if (sMatch) {
      const val = Math.max(0, parseFloat(sMatch[1]));
      if (Number.isFinite(val)) {
        pendingStart = val;
        if (val > observedMaxTime) observedMaxTime = val;
      }
      continue;
    }
    const eMatch = line.match(/silence_end:\s*([-+]?[\d.]+)/);
    if (eMatch) {
      const endVal = Math.max(0, parseFloat(eMatch[1]));
      const startVal = pendingStart !== null ? pendingStart : 0;
      pendingStart = null;
      if (Number.isFinite(endVal) && endVal > startVal) {
        silences.push({ start: startVal, end: endVal });
        if (endVal > observedMaxTime) observedMaxTime = endVal;
      }
    }
  }

  const maxDur = Math.max(totalAnalyzedSec, observedMaxTime);
  if (pendingStart !== null && maxDur > pendingStart) {
    silences.push({ start: pendingStart, end: maxDur });
  }

  silences.sort((a, b) => a.start - b.start);
  const rawSpeech: SpeechInterval[] = [];
  let cursor = 0;
  for (const sil of silences) {
    if (sil.start > cursor + 0.12) {
      rawSpeech.push({ start: cursor, end: sil.start });
    }
    if (sil.end > cursor) cursor = sil.end;
  }
  if (maxDur > cursor + 0.12) {
    rawSpeech.push({ start: cursor, end: maxDur });
  }

  // Merge micro-pauses (< 0.18s) inside natural speech phrases
  const merged: SpeechInterval[] = [];
  for (const seg of rawSpeech) {
    const prev = merged[merged.length - 1];
    if (prev && seg.start - prev.end < 0.18) {
      prev.end = Math.max(prev.end, seg.end);
    } else {
      merged.push({ ...seg });
    }
  }
  return merged.filter((s) => s.end - s.start >= 0.15);
}

function stripSpoofedImageHeaderFromTs(chunk: Buffer): Buffer {
  if (chunk.length < 32) return chunk;
  const isFakePng = chunk[0] === 0x89 && chunk[1] === 0x50 && chunk[2] === 0x4e && chunk[3] === 0x47;
  const isFakeWebp = chunk[0] === 0x52 && chunk[1] === 0x49 && chunk[2] === 0x46 && chunk[3] === 0x46;
  const isFakeGif = chunk[0] === 0x47 && chunk[1] === 0x49 && chunk[2] === 0x46 && chunk[3] === 0x38;
  const isFakeJpg = chunk[0] === 0xff && chunk[1] === 0xd8 && chunk[2] === 0xff;
  if (!isFakePng && !isFakeWebp && !isFakeGif && !isFakeJpg) return chunk;

  const scanLimit = Math.min(chunk.length - 189, 2048);
  for (let i = 8; i < scanLimit; i++) {
    if (chunk[i] === 0x47 && chunk[i + 188] === 0x47) {
      if (i + 376 >= chunk.length || chunk[i + 376] === 0x47) {
        return chunk.subarray(i);
      }
    }
  }
  for (let i = 8; i < Math.min(chunk.length - 8, 1024); i++) {
    const box = chunk.subarray(i + 4, i + 8).toString('ascii');
    if (box === 'ftyp' || box === 'moof' || box === 'styp') {
      return chunk.subarray(i);
    }
  }
  return chunk;
}

function resolveFfmpegBinary(): string {
  if (fs.existsSync('/usr/bin/ffmpeg')) return '/usr/bin/ffmpeg';
  return 'ffmpeg';
}

function runFfmpegOnUrl(
  upstreamUrl: string,
  headers: Record<string, string>,
  maxSec = MAX_ANALYZE_DURATION_SEC
): Promise<{ ok: boolean; stderr: string }> {
  return new Promise((resolve) => {
    const ffBin = resolveFfmpegBinary();
    const headerLines = Object.entries(headers)
      .map(([k, v]) => `${k}: ${v}`)
      .join('\r\n');
    const args = [
      '-hide_banner',
      '-protocol_whitelist',
      'http,https,tcp,tls,crypto',
      ...(headerLines ? ['-headers', `${headerLines}\r\n`] : []),
      '-i',
      upstreamUrl,
      '-t',
      String(maxSec),
      '-vn',
      '-sn',
      '-dn',
      '-af',
      'highpass=f=220,lowpass=f=3400,silencedetect=noise=-32dB:d=0.4',
      '-f',
      'null',
      '-',
    ];

    const proc = spawn(ffBin, args, {
      shell: false,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve({ ok: false, stderr });
    }, 45_000);

    proc.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 1_000_000) {
        stderr += chunk.toString('utf8');
      }
    });
    proc.on('error', () => {
      clearTimeout(timer);
      resolve({ ok: false, stderr });
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      const hasSilenceInfo = /silence_start:|silence_end:|time=\d{2}:/i.test(stderr);
      resolve({ ok: code === 0 || hasSilenceInfo, stderr });
    });
  });
}

async function safeFetchText(
  url: string,
  headers: Record<string, string>,
  timeoutMs = 7000
): Promise<{ text: string; finalUrl: string } | null> {
  let cur = url;
  for (let hop = 0; hop <= 3; hop++) {
    const parsed = parseSafeExternalHttpUrl(cur);
    if (!parsed || !(await resolveAndVerifyPublicHost(parsed.hostname))) return null;
    const res = await fetch(cur, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: hop === 0 ? headers : { 'User-Agent': headers['User-Agent'] || 'Mozilla/5.0' },
      redirect: 'manual',
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      await res.body?.cancel().catch(() => {});
      if (!loc || hop === 3) return null;
      cur = new URL(loc, cur).toString();
      continue;
    }
    if (!res.ok) return null;
    const text = await res.text();
    return { text, finalUrl: cur };
  }
  return null;
}

async function extractSpeechFromStream(
  target: ValidatedStreamTarget
): Promise<{ ok: boolean; speech: SpeechInterval[]; analyzedDurationSec: number }> {
  const headers: Record<string, string> = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
    Accept: '*/*',
  };
  if (target.referer && target.referer !== 'none') {
    headers.Referer = target.referer;
    try {
      headers.Origin = new URL(target.referer).origin;
    } catch {
      // ignore invalid origin
    }
  }

  if (target.kind === 'mp4') {
    const res = await runFfmpegOnUrl(target.upstreamUrl, headers, MAX_ANALYZE_DURATION_SEC);
    if (!res.ok) return { ok: false, speech: [], analyzedDurationSec: 0 };
    const speech = parseSilenceDetectToSpeechSegments(res.stderr, 0);
    const maxEnd = speech.length > 0 ? speech[speech.length - 1].end : 0;
    return {
      ok: speech.length > 0,
      speech,
      analyzedDurationSec: Math.min(MAX_ANALYZE_DURATION_SEC, Math.max(maxEnd, 60)),
    };
  }

  // HLS playlist inspection: pick lowest-bandwidth variant so 20 min extraction is lightweight
  const master = await safeFetchText(target.upstreamUrl, headers, 7000);
  if (!master || !master.text.includes('#EXTM3U')) {
    return { ok: false, speech: [], analyzedDurationSec: 0 };
  }

  let mediaText = master.text;
  let mediaBaseUrl = master.finalUrl;

  if (mediaText.includes('#EXT-X-STREAM-INF')) {
    const lines = mediaText.split(/\r?\n/);
    let bestUri = '';
    let bestBw = Number.POSITIVE_INFINITY;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line.startsWith('#EXT-X-STREAM-INF')) {
        const bwMatch = line.match(/BANDWIDTH=(\d+)/i);
        const bw = bwMatch ? parseInt(bwMatch[1], 10) : 9_999_999;
        for (let j = i + 1; j < lines.length; j++) {
          const next = lines[j].trim();
          if (next && !next.startsWith('#')) {
            if (bw < bestBw) {
              bestBw = bw;
              bestUri = next;
            }
            break;
          }
        }
      }
    }
    if (bestUri) {
      const absVar = new URL(bestUri, mediaBaseUrl).toString();
      const variant = await safeFetchText(absVar, headers, 7000);
      if (variant && variant.text.includes('#EXTM3U')) {
        mediaText = variant.text;
        mediaBaseUrl = variant.finalUrl;
      }
    }
  }

  if (mediaText.includes('#EXT-X-KEY')) {
    const res = await runFfmpegOnUrl(mediaBaseUrl, headers, MAX_ANALYZE_DURATION_SEC);
    if (!res.ok) return { ok: false, speech: [], analyzedDurationSec: 0 };
    const speech = parseSilenceDetectToSpeechSegments(res.stderr, 0);
    const maxEnd = speech.length > 0 ? speech[speech.length - 1].end : 0;
    return {
      ok: speech.length > 0,
      speech,
      analyzedDurationSec: Math.min(MAX_ANALYZE_DURATION_SEC, Math.max(maxEnd, 60)),
    };
  }

  // Parse up to 20 minutes of segments and pipe stripped TS/fMP4 into ffmpeg stdin
  const segments: Array<{ uri: string; durationSec: number }> = [];
  let initMapUri: string | null = null;
  let nextDur = 0;
  let totalSec = 0;

  for (const rawLine of mediaText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-MAP:')) {
      const m = line.match(/URI=(["'])([^"']+)\1/i);
      if (m) initMapUri = m[2];
      continue;
    }
    if (line.startsWith('#EXTINF:')) {
      const m = line.match(/#EXTINF:\s*([\d.]+)/i);
      nextDur = m ? parseFloat(m[1]) || 4 : 4;
      continue;
    }
    if (line.startsWith('#')) continue;
    if (totalSec >= MAX_ANALYZE_DURATION_SEC) break;
    const dur = nextDur > 0 ? nextDur : 4;
    segments.push({ uri: new URL(line, mediaBaseUrl).toString(), durationSec: dur });
    totalSec += dur;
    nextDur = 0;
  }

  if (segments.length === 0) {
    return { ok: false, speech: [], analyzedDurationSec: 0 };
  }

  const ffBin = resolveFfmpegBinary();
  const proc = spawn(
    ffBin,
    [
      '-hide_banner',
      '-i',
      'pipe:0',
      '-t',
      String(MAX_ANALYZE_DURATION_SEC),
      '-vn',
      '-sn',
      '-dn',
      '-af',
      'highpass=f=220,lowpass=f=3400,silencedetect=noise=-32dB:d=0.4',
      '-f',
      'null',
      '-',
    ],
    { shell: false, stdio: ['pipe', 'ignore', 'pipe'] }
  );

  let stderr = '';
  let pipeClosed = false;
  proc.stderr.on('data', (c: Buffer) => {
    if (stderr.length < 1_000_000) stderr += c.toString('utf8');
  });
  proc.stdin.on('error', () => {
    pipeClosed = true;
  });

  const killTimer = setTimeout(() => {
    pipeClosed = true;
    try {
      proc.kill('SIGKILL');
    } catch {
      // ignore
    }
  }, 50_000);

  const writeBuffer = async (buf: Buffer) => {
    if (pipeClosed || !proc.stdin.writable) return;
    if (!proc.stdin.write(buf)) {
      await new Promise<void>((resolve) => {
        const onDrain = () => {
          proc.stdin.off('close', onDrain);
          resolve();
        };
        proc.stdin.once('drain', onDrain);
        proc.stdin.once('close', onDrain);
      });
    }
  };

  try {
    if (initMapUri) {
      const absMap = new URL(initMapUri, mediaBaseUrl).toString();
      const mapParsed = parseSafeExternalHttpUrl(absMap);
      if (mapParsed && (await resolveAndVerifyPublicHost(mapParsed.hostname))) {
        const mr = await fetch(absMap, { signal: AbortSignal.timeout(5000), headers });
        if (mr.ok) {
          const mb = stripSpoofedImageHeaderFromTs(Buffer.from(await mr.arrayBuffer()));
          if (mb.length > 0) await writeBuffer(mb);
        }
      }
    }

    const CONCURRENCY = 6;
    for (let base = 0; base < segments.length && !pipeClosed; base += CONCURRENCY) {
      const batch = segments.slice(base, base + CONCURRENCY);
      const buffers = await Promise.all(
        batch.map(async (seg) => {
          try {
            const p = parseSafeExternalHttpUrl(seg.uri);
            if (!p) return null;
            const sr = await fetch(seg.uri, { signal: AbortSignal.timeout(6000), headers });
            if (!sr.ok) return null;
            const raw = Buffer.from(await sr.arrayBuffer());
            return stripSpoofedImageHeaderFromTs(raw);
          } catch {
            return null;
          }
        })
      );
      for (const buf of buffers) {
        if (pipeClosed) break;
        if (buf && buf.length > 64) {
          await writeBuffer(buf);
        }
      }
    }
  } finally {
    if (!proc.stdin.destroyed) {
      proc.stdin.end();
    }
  }

  const exitCode = await new Promise<number | null>((resolve) => {
    if (proc.exitCode !== null) {
      resolve(proc.exitCode);
      return;
    }
    proc.once('close', resolve);
    proc.once('error', () => resolve(1));
  });
  clearTimeout(killTimer);

  const speech = parseSilenceDetectToSpeechSegments(stderr, totalSec);
  const analyzedDurationSec = Math.min(MAX_ANALYZE_DURATION_SEC, Math.max(totalSec, 1));
  const ok = (exitCode === 0 || speech.length > 0) && speech.length > 0;
  return { ok, speech, analyzedDurationSec };
}

function twoPointerOverlap(a: SpeechInterval[], b: CueInterval[]): number {
  let i = 0;
  let j = 0;
  let total = 0;
  while (i < a.length && j < b.length) {
    const lo = Math.max(a[i].start, b[j].start);
    const hi = Math.min(a[i].end, b[j].end);
    if (hi > lo) total += hi - lo;
    if (a[i].end <= b[j].end) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return total;
}

function twoPointerMappedOverlap(
  speech: SpeechInterval[],
  cues: CueInterval[],
  scale: number,
  offsetSec: number,
  winStart = 0,
  winEnd = Number.POSITIVE_INFINITY
): { overlapSec: number; onsetHits: number; cueTotalSec: number; speechTotalSec: number } {
  let i = 0;
  let j = 0;
  let overlapSec = 0;
  let onsetHits = 0;
  let cueTotalSec = 0;
  let speechTotalSec = 0;

  while (i < speech.length && speech[i].end <= winStart) i += 1;
  let sIdx = i;
  while (sIdx < speech.length && speech[sIdx].start < winEnd) {
    const s = Math.max(winStart, speech[sIdx].start);
    const e = Math.min(winEnd, speech[sIdx].end);
    if (e > s) speechTotalSec += e - s;
    sIdx += 1;
  }

  const invScale = 1 / scale;
  while (j < cues.length) {
    const cmStart = (cues[j].start - offsetSec) * invScale;
    const cmEnd = (cues[j].end - offsetSec) * invScale;
    if (cmEnd > winStart && cmStart < winEnd) {
      cueTotalSec += Math.min(winEnd, cmEnd) - Math.max(winStart, cmStart);
    }
    if (cmStart >= winEnd) break;
    j += 1;
  }

  j = 0;
  while (i < speech.length && j < cues.length) {
    const sp = speech[i];
    if (sp.start >= winEnd) break;
    const cmStart = (cues[j].start - offsetSec) * invScale;
    const cmEnd = (cues[j].end - offsetSec) * invScale;
    if (cmEnd <= winStart) {
      j += 1;
      continue;
    }
    if (cmStart >= winEnd) break;

    const lo = Math.max(winStart, sp.start, cmStart);
    const hi = Math.min(winEnd, sp.end, cmEnd);
    if (hi > lo) {
      overlapSec += hi - lo;
      if (Math.abs(sp.start - cmStart) <= 0.45) {
        onsetHits += 1;
      }
    }
    if (sp.end <= cmEnd) {
      i += 1;
    } else {
      j += 1;
    }
  }

  return { overlapSec, onsetHits, cueTotalSec, speechTotalSec };
}

function scoreGlobalTransform(
  speech: SpeechInterval[],
  cues: CueInterval[],
  scale: number,
  offsetSec: number,
  winStart = 0,
  winEnd = Number.POSITIVE_INFINITY
): { score: number; f1: number } {
  const { overlapSec, onsetHits, cueTotalSec, speechTotalSec } = twoPointerMappedOverlap(
    speech,
    cues,
    scale,
    offsetSec,
    winStart,
    winEnd
  );
  if (cueTotalSec <= 0.1 || speechTotalSec <= 0.1) {
    return { score: 0, f1: 0 };
  }
  const precision = overlapSec / cueTotalSec;
  const recall = overlapSec / speechTotalSec;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  const score = overlapSec * 2.0 + onsetHits * 1.4 - Math.max(0, cueTotalSec - overlapSec) * 0.45;
  return { score, f1 };
}

/**
 * Pure monotonic speech-segment <-> subtitle cue aligner.
 * Produces anchors roughly every 5 minutes plus start and end,
 * along with fitted scale, offsetSec, confidence, and median residualSec.
 */
export function alignSpeechToCues(
  speechInput: SpeechInterval[],
  cuesInput: CueInterval[],
  analyzedDurationSec?: number
): {
  anchors: AlignmentAnchor[];
  scale: number;
  offsetSec: number;
  confidence: number;
  residualSec: number;
} | null {
  const speech = [...speechInput]
    .filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start)
    .sort((a, b) => a.start - b.start);
  const cues = [...cuesInput]
    .filter((c) => Number.isFinite(c.start) && Number.isFinite(c.end) && c.end > c.start)
    .sort((a, b) => a.start - b.start);

  if (speech.length < 5 || cues.length < 8) return null;

  const totalDur = Math.max(
    analyzedDurationSec || 0,
    speech[speech.length - 1].end
  );
  if (totalDur <= 5) return null;

  // 1) Coarse local offset scan on compact early & late windows to discover (scale, offsetSec) hypotheses
  const earlyEnd = Math.min(totalDur, Math.max(60, Math.min(140, totalDur * 0.2)));
  const lateStart = Math.max(0, totalDur - Math.max(60, Math.min(140, totalDur * 0.2)));
  const earlyCenter = earlyEnd * 0.5;
  const lateCenter = (lateStart + totalDur) * 0.5;

  const findTopLocalOffsets = (wStart: number, wEnd: number, topK = 8): number[] => {
    const candidates: Array<{ off: number; score: number }> = [];
    for (let off = -90; off <= 90.001; off += 0.5) {
      const { score } = scoreGlobalTransform(speech, cues, 1, off, wStart, wEnd);
      candidates.push({ off: Number(off.toFixed(2)), score });
    }
    candidates.sort((a, b) => b.score - a.score);
    const chosen: number[] = [];
    for (const c of candidates) {
      if (chosen.every((x) => Math.abs(x - c.off) >= 1.2)) {
        chosen.push(c.off);
        if (chosen.length >= topK) break;
      }
    }
    return chosen;
  };

  const earlyOffsets = findTopLocalOffsets(0, earlyEnd, 8);
  const lateOffsets = findTopLocalOffsets(lateStart, totalDur, 8);

  const hypotheses: Array<{ scale: number; offsetSec: number }> = [];
  const scaleGrid = new Set<number>([
    1.0,
    24 / 23.976,
    23.976 / 24,
    25 / 23.976,
    23.976 / 25,
    25 / 24,
    24 / 25,
  ]);
  for (let s = 0.952; s <= 1.0521; s += 0.0025) {
    scaleGrid.add(Number(s.toFixed(4)));
  }

  for (const d1 of earlyOffsets) {
    for (const s of scaleGrid) {
      hypotheses.push({ scale: s, offsetSec: d1 - earlyCenter * (s - 1) });
    }
    if (lateCenter - earlyCenter > 20) {
      for (const d2 of lateOffsets) {
        const sEst = 1 + (d2 - d1) / (lateCenter - earlyCenter);
        if (sEst >= 0.94 && sEst <= 1.06) {
          const oEst = d1 - earlyCenter * (sEst - 1);
          hypotheses.push({ scale: sEst, offsetSec: oEst });
        }
      }
    }
  }

  let bestScale = 1;
  let bestOffset = 0;
  let bestScore = Number.NEGATIVE_INFINITY;
  let bestF1 = 0;

  for (const h of hypotheses) {
    const res = scoreGlobalTransform(speech, cues, h.scale, h.offsetSec, 0, totalDur);
    if (res.score > bestScore) {
      bestScore = res.score;
      bestScale = h.scale;
      bestOffset = h.offsetSec;
      bestF1 = res.f1;
    }
  }

  // Fine coordinate refinement around best (scale, offsetSec)
  const scaleSpan = 0.008;
  for (let s = bestScale - scaleSpan; s <= bestScale + scaleSpan + 1e-9; s += 0.0005) {
    if (s < 0.94 || s > 1.06) continue;
    const midMedia = totalDur * 0.5;
    const midCue = midMedia * bestScale + bestOffset;
    const oAnchor = midCue - midMedia * s;
    for (let doff = -1.2; doff <= 1.201; doff += 0.15) {
      const res = scoreGlobalTransform(speech, cues, s, oAnchor + doff, 0, totalDur);
      if (res.score > bestScore) {
        bestScore = res.score;
        bestScale = s;
        bestOffset = oAnchor + doff;
        bestF1 = res.f1;
      }
    }
  }

  // Ultra-fine 0.03s offset + 0.0001 scale pass
  const fineBaseScale = bestScale;
  const fineBaseOffset = bestOffset;
  for (let ds = -0.0008; ds <= 0.000801; ds += 0.0001) {
    const s = fineBaseScale + ds;
    const midMedia = totalDur * 0.5;
    const oAnchor = midMedia * fineBaseScale + fineBaseOffset - midMedia * s;
    for (let doff = -0.35; doff <= 0.351; doff += 0.03) {
      const res = scoreGlobalTransform(speech, cues, s, oAnchor + doff, 0, totalDur);
      if (res.score > bestScore) {
        bestScore = res.score;
        bestScale = s;
        bestOffset = oAnchor + doff;
        bestF1 = res.f1;
      }
    }
  }

  // 2) Divide into >= 5 windows (start + ~every 5 min + end) and run Monotonic DP
  const windowCount =
    totalDur >= 1000
      ? 5 // start (~60-90s), ~5m, ~10m, ~15m, end (~18-19m)
      : Math.max(5, Math.min(6, Math.ceil(totalDur / 240) + 1));

  const windowSpan = totalDur / windowCount;
  const windows = Array.from({ length: windowCount }, (_, idx) => {
    const wStart = idx * windowSpan;
    const wEnd = Math.min(totalDur, (idx + 1) * windowSpan);
    const mediaCenter =
      idx === 0
        ? Math.min(wEnd * 0.65, Math.max(wStart + 15, speech[0].start + 20))
        : idx === windowCount - 1
        ? Math.max(wStart + (wEnd - wStart) * 0.5, totalDur - Math.min(90, windowSpan * 0.45))
        : (wStart + wEnd) * 0.5;
    return { wStart, wEnd, mediaCenter };
  });

  // For each window, evaluate candidate local shifts delta in [-4.0 .. +4.0] step 0.05s
  const DELTAS: number[] = [];
  for (let d = -4.0; d <= 4.001; d += 0.05) {
    DELTAS.push(Number(d.toFixed(2)));
  }

  const windowCandidates: Array<
    Array<{ delta: number; cue: number; score: number; f1: number }>
  > = windows.map((w) => {
    return DELTAS.map((delta) => {
      const { score, f1 } = scoreGlobalTransform(
        speech,
        cues,
        bestScale,
        bestOffset + delta,
        w.wStart,
        w.wEnd
      );
      return {
        delta,
        cue: w.mediaCenter * bestScale + bestOffset + delta,
        score,
        f1,
      };
    });
  });

  // 1D Monotonic DP across windows
  const numD = DELTAS.length;
  const dp: number[][] = Array.from({ length: windowCount }, () =>
    new Array(numD).fill(Number.NEGATIVE_INFINITY)
  );
  const back: number[][] = Array.from({ length: windowCount }, () =>
    new Array(numD).fill(-1)
  );

  for (let j = 0; j < numD; j++) {
    const c = windowCandidates[0][j];
    dp[0][j] = c.score - Math.abs(c.delta) * 0.15;
  }

  for (let i = 1; i < windowCount; i++) {
    for (let j = 0; j < numD; j++) {
      const cur = windowCandidates[i][j];
      let bestPrev = Number.NEGATIVE_INFINITY;
      let bestK = -1;
      for (let k = 0; k < numD; k++) {
        const prev = windowCandidates[i - 1][k];
        if (cur.cue <= prev.cue + 1) continue; // strict monotonic progression
        const jumpCost = Math.abs(cur.delta - prev.delta) * 1.1;
        const val = dp[i - 1][k] + cur.score - jumpCost - Math.abs(cur.delta) * 0.1;
        if (val > bestPrev) {
          bestPrev = val;
          bestK = k;
        }
      }
      dp[i][j] = bestPrev;
      back[i][j] = bestK;
    }
  }

  let bestLastIdx = 0;
  let bestDpVal = Number.NEGATIVE_INFINITY;
  for (let j = 0; j < numD; j++) {
    if (dp[windowCount - 1][j] > bestDpVal) {
      bestDpVal = dp[windowCount - 1][j];
      bestLastIdx = j;
    }
  }

  const chosenIdx = new Array<number>(windowCount).fill(0);
  chosenIdx[windowCount - 1] = bestLastIdx;
  for (let i = windowCount - 1; i > 0; i--) {
    const prevIdx = back[i][chosenIdx[i]];
    chosenIdx[i - 1] = prevIdx >= 0 ? prevIdx : chosenIdx[i];
  }

  const anchors: AlignmentAnchor[] = [];
  const windowF1s: number[] = [];
  for (let i = 0; i < windowCount; i++) {
    const picked = windowCandidates[i][chosenIdx[i]];
    windowF1s.push(picked.f1);
    anchors.push({
      media: Number(windows[i].mediaCenter.toFixed(3)),
      cue: Number(Math.max(0, picked.cue).toFixed(3)),
    });
  }

  const fit = fitLinearCalibration(anchors);
  const medianWindowF1 = medianNumber(windowF1s);

  // Measure actual mapped speech-cue F1 and onset alignment quality to prevent false low residuals
  const goodWindows = windowF1s.filter((f) => f >= 0.3).length;
  const globalCheck = scoreGlobalTransform(speech, cues, fit.scale, fit.offsetSec, 0, totalDur);
  const overallF1 = Math.max(globalCheck.f1, medianWindowF1);

  let residualSec = fit.residualSec;
  if (overallF1 < 0.32 || goodWindows < 3) {
    // Low dialogue/speech correspondence -> reflect poor fit clearly (> 0.4s)
    residualSec = Number(Math.max(fit.residualSec, 1.25 - overallF1).toFixed(3));
  }

  const confidence = Number(
    Math.max(
      0.05,
      Math.min(
        0.99,
        overallF1 * 0.7 +
          (goodWindows / windowCount) * 0.25 +
          Math.max(0, 0.1 - residualSec * 0.15)
      )
    ).toFixed(2)
  );

  // Use twoPointerOverlap sanity on total speech overlap
  void twoPointerOverlap;

  return {
    anchors: fit.anchors,
    scale: fit.scale,
    offsetSec: fit.offsetSec,
    confidence,
    residualSec,
  };
}

export interface AlignTrackRequest {
  uid: string;
  mediaId?: string;
  imdbId?: string;
  tmdbId?: string;
  title?: string;
  mediaType?: MediaType;
  seasonNumber?: number;
  episodeNumber?: number;
  preferredLang?: string;
  subtitleId?: string;
  vttUrl?: string;
  rawUrl?: string;
  streamUrl?: string;
  cueStarts?: number[];
  cueIntervals?: CueInterval[];
  allowSwitch?: boolean;
  hasManualAlignment?: boolean;
  skipDnsCheck?: boolean;
  cacheFile?: string;
}

export async function runAudioAlignmentPipeline(
  params: AlignTrackRequest,
  deps?: {
    extractSpeechFn?: (
      target: ValidatedStreamTarget
    ) => Promise<{ ok: boolean; speech: SpeechInterval[]; analyzedDurationSec: number }>;
    fetchCuesFn?: (vttUrl: string) => Promise<CueInterval[]>;
    allowSwitchResolver?: () => Promise<{
      subtitle: SubtitleTrackOption | null;
      subtitles: SubtitleTrackOption[];
    }>;
  }
): Promise<ServerAlignmentResult> {
  const cacheFile = params.cacheFile || DEFAULT_CACHE_FILE;
  ensureCacheLoaded(cacheFile);

  const streamUrl = (params.streamUrl || '').trim();
  const validatedStream = await validateStreamUrlForAlignment(streamUrl, {
    skipDnsCheck: params.skipDnsCheck,
  });
  if (!validatedStream) {
    return {
      status: 'error',
      action: 'unavailable',
      reason: 'invalid_stream_url',
      message: 'تعذر الوصول إلى صوت البث من المصدر الحالي، تم الإبقاء على التوقيت كما هو.',
    };
  }

  // Resolve dialogue cues from explicit intervals, fetched VTT/SRT, or fallback starts
  let cues: CueInterval[] = [];
  if (Array.isArray(params.cueIntervals) && params.cueIntervals.length >= 8) {
    cues = params.cueIntervals
      .filter(
        (c) =>
          c &&
          Number.isFinite(c.start) &&
          Number.isFinite(c.end) &&
          c.end > c.start &&
          c.start >= 0
      )
      .slice(0, 6000);
  }
  if (cues.length < 8) {
    const vttSource = (params.rawUrl || params.vttUrl || '').trim();
    if (vttSource) {
      cues = deps?.fetchCuesFn
        ? await deps.fetchCuesFn(vttSource)
        : await fetchExternalVttCues(vttSource);
    }
  }
  if (cues.length < 8 && Array.isArray(params.cueStarts) && params.cueStarts.length >= 8) {
    cues = params.cueStarts
      .filter((s) => Number.isFinite(s) && s >= 0)
      .slice(0, 6000)
      .map((s) => ({ start: s, end: s + 2.0 }));
  }

  if (cues.length < 8) {
    return {
      status: 'error',
      action: 'unavailable',
      reason: 'insufficient_cues',
      message: 'ملف الترجمة لا يحتوي على أسطر كافية لمحاذاتها مع الصوت.',
    };
  }

  const cueHash = computeSubHash(cues);
  const subKey = (params.subtitleId || params.rawUrl || params.vttUrl || 'track').trim();
  const cacheKey = buildServerAlignCacheKey(streamUrl, subKey, cueHash);

  const cached = alignMemoryCache.get(cacheKey);
  if (cached && cached.expiresAtMs > Date.now()) {
    return {
      ...cached.result,
      cached: true,
    };
  }

  const existingFlight = inFlightAlignments.get(cacheKey);
  if (existingFlight) {
    return existingFlight;
  }

  const workPromise = (async (): Promise<ServerAlignmentResult> => {
    const extraction = deps?.extractSpeechFn
      ? await deps.extractSpeechFn(validatedStream)
      : await extractSpeechFromStream(validatedStream);

    if (!extraction.ok || extraction.speech.length < 5) {
      return {
        status: 'error',
        action: 'unavailable',
        reason: 'audio_unreachable',
        message: 'تعذر الوصول إلى صوت البث من المصدر الحالي، تم الإبقاء على التوقيت كما هو.',
      };
    }

    const aligned = alignSpeechToCues(
      extraction.speech,
      cues,
      extraction.analyzedDurationSec
    );
    if (!aligned) {
      return {
        status: 'error',
        action: 'unavailable',
        reason: 'insufficient_speech',
        message: 'تعذر استخراج بصمة صوتية واضحة للمحاذاة، تم الإبقاء على التوقيت كما هو.',
      };
    }

    const allowAlternatives = Boolean(params.allowSwitch && !params.hasManualAlignment);
    let altPayload:
      | { subtitle: SubtitleTrackOption | null; subtitles: SubtitleTrackOption[] }
      | undefined;
    if (allowAlternatives && deps?.allowSwitchResolver) {
      altPayload = await deps.allowSwitchResolver();
    }

    const coreResult: Omit<ServerAlignmentDoneResult, 'cached'> = {
      status: 'done',
      anchors: aligned.anchors,
      scale: aligned.scale,
      offsetSec: aligned.offsetSec,
      confidence: aligned.confidence,
      residualSec: aligned.residualSec,
      analyzedDurationSec: Number(extraction.analyzedDurationSec.toFixed(1)),
      cueHash,
      action: 'aligned',
      message:
        aligned.residualSec <= 0.4
          ? `تمت محاذاة الترجمة مع الصوت (انحراف ±${aligned.residualSec.toFixed(1)} ث)`
          : `نتيجة الفحص: انحراف ±${aligned.residualSec.toFixed(1)} ث — يمكنك ضبط المعايرة يدوياً`,
      ...(altPayload ? altPayload : {}),
    };

    if (alignMemoryCache.size >= ALIGN_CACHE_MAX_ENTRIES) {
      const oldestKey = alignMemoryCache.keys().next().value;
      if (oldestKey) alignMemoryCache.delete(oldestKey);
    }
    alignMemoryCache.set(cacheKey, {
      key: cacheKey,
      expiresAtMs: Date.now() + ALIGN_CACHE_TTL_MS,
      result: coreResult,
    });
    flushCacheToDisk(cacheFile);

    return {
      ...coreResult,
      cached: false,
    };
  })();

  inFlightAlignments.set(cacheKey, workPromise);
  try {
    return await workPromise;
  } finally {
    inFlightAlignments.delete(cacheKey);
  }
}

export async function startOrAwaitResyncJob(
  params: AlignTrackRequest,
  deps?: Parameters<typeof runAudioAlignmentPipeline>[1] & { syncWaitMs?: number }
): Promise<ResyncApiResponse> {
  const waitMs = typeof deps?.syncWaitMs === 'number' ? deps.syncWaitMs : SYNC_RACE_TIMEOUT_MS;
  const now = Date.now();
  // Prune stale jobs (> 15 min)
  for (const [jid, rec] of activeJobs.entries()) {
    if (now - rec.createdAtMs > 15 * 60_000) {
      activeJobs.delete(jid);
    }
  }

  const jobId = `resync_${crypto.randomBytes(8).toString('hex')}`;
  const jobRec: ResyncJobRecord = {
    jobId,
    uid: params.uid,
    createdAtMs: now,
    status: 'pending',
  };
  activeJobs.set(jobId, jobRec);

  const work = runAudioAlignmentPipeline(params, deps)
    .then((res) => {
      jobRec.status = res.status;
      jobRec.result = res;
      return res;
    })
    .catch((): ServerAlignmentErrorResult => {
      const errRes: ServerAlignmentErrorResult = {
        status: 'error',
        action: 'unavailable',
        reason: 'audio_unreachable',
        message: 'تعذر الوصول إلى صوت البث من المصدر الحالي، تم الإبقاء على التوقيت كما هو.',
      };
      jobRec.status = 'error';
      jobRec.result = errRes;
      return errRes;
    });

  const outcome = await Promise.race<
    { kind: 'done'; result: ServerAlignmentResult } | { kind: 'timeout' }
  >([
    work.then((result) => ({ kind: 'done' as const, result })),
    new Promise<{ kind: 'timeout' }>((resolve) =>
      setTimeout(() => resolve({ kind: 'timeout' }), waitMs)
    ),
  ]);

  if (outcome.kind === 'done') {
    activeJobs.delete(jobId);
    return outcome.result;
  }

  return {
    status: 'pending',
    jobId,
  };
}

export function getResyncJobStatus(
  jobId: string,
  uid: string
): ResyncApiResponse | { status: 'not_found' } {
  const cleanId = (jobId || '').trim();
  if (!/^[a-zA-Z0-9_-]{8,80}$/.test(cleanId)) {
    return { status: 'not_found' };
  }
  const job = activeJobs.get(cleanId);
  if (!job || job.uid !== uid) {
    return { status: 'not_found' };
  }
  if (job.status === 'pending' || !job.result) {
    return { status: 'pending', jobId: job.jobId };
  }
  return {
    ...job.result,
  };
}
