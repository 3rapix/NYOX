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

export interface SpeechEnvelopeWindow {
  startSec: number;
  durationSec: number;
  /** 50 ms resolution binary mask (1 = speech active, 0 = silence/noise) */
  mask: Uint8Array;
}

export interface StreamSpeechEnvelope {
  win1: SpeechEnvelopeWindow;
  win2: SpeechEnvelopeWindow | null;
  mediaDurationSec: number;
  speechDensityPerMin: number;
}

export interface ServerAlignmentDoneResult {
  status: 'done';
  anchors: AlignmentAnchor[];
  scale: number;
  offsetSec: number;
  confidence: number;
  residualSec: number;
  score1: number;
  cached: boolean;
  analyzedDurationSec: number;
  cueHash: string;
  action: 'aligned' | 'switched';
  switchedSubtitle?: boolean;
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
    | 'insufficient_speech'
    | 'no_matching_track';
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

interface PersistedAlignCacheEntry {
  key: string;
  expiresAtMs: number;
  result: Omit<ServerAlignmentDoneResult, 'cached'>;
}

interface SerializedEnvelopeWindow {
  startSec: number;
  durationSec: number;
  frameCount: number;
  bitmapBase64: string;
}

interface PersistedEnvelopeCacheEntry {
  key: string;
  expiresAtMs: number;
  mediaDurationSec: number;
  speechDensityPerMin: number;
  win1: SerializedEnvelopeWindow;
  win2: SerializedEnvelopeWindow | null;
}

interface ResyncJobRecord {
  jobId: string;
  uid: string;
  createdAtMs: number;
  status: 'pending' | 'done' | 'error';
  result?: ServerAlignmentResult;
}

export const FRAME_SEC = 0.05; // 50 ms frame step (20 Hz)
export const PCM_SAMPLE_RATE = 16000;
export const SAMPLES_PER_FRAME = 800; // 16000 * 0.05
export const BYTES_PER_FRAME = SAMPLES_PER_FRAME * 2; // s16le mono
export const MAX_LAG_SEC = 120;
export const MAX_LAG_FRAMES = Math.round(MAX_LAG_SEC / FRAME_SEC); // 2400
export const WINDOW1_MAX_SEC = 600; // 10 minutes
export const WINDOW2_MIN_MEDIA_DURATION_SEC = 900; // >= 15 min so Window 2 (70-80%, >=5m) is distinct from Window 1
export const WINDOW2_MIN_DURATION_SEC = 300; // at least 5 minutes
export const WINDOW2_MAX_DURATION_SEC = 600;
export const ALIGN_SCORE_THRESHOLD = 0.35;
export const ALIGN_RESIDUAL_THRESHOLD_SEC = 0.4;

const ALIGN_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const ALIGN_CACHE_MAX_ENTRIES = 500;
const ENVELOPE_CACHE_MAX_ENTRIES = 250;
const SYNC_RACE_TIMEOUT_MS = 5000;
const DEFAULT_CACHE_FILE = path.join(os.tmpdir(), 'nyxo-subtitle-align-cache-v2.json');
const DEFAULT_ENVELOPE_CACHE_FILE = path.join(os.tmpdir(), 'nyxo-subtitle-stream-env-v1.json');

const alignMemoryCache = new Map<string, PersistedAlignCacheEntry>();
const envelopeMemoryCache = new Map<string, PersistedEnvelopeCacheEntry>();
const inFlightAlignments = new Map<string, Promise<ServerAlignmentResult>>();
const inFlightEnvelopes = new Map<string, Promise<StreamSpeechEnvelope | null>>();
const activeJobs = new Map<string, ResyncJobRecord>();
const loadedAlignCacheFiles = new Set<string>();
const loadedEnvCacheFiles = new Set<string>();

function resolveEnvelopeCacheFile(alignCacheFile: string): string {
  if (alignCacheFile === DEFAULT_CACHE_FILE) {
    return DEFAULT_ENVELOPE_CACHE_FILE;
  }
  const dir = path.dirname(alignCacheFile);
  const base = path.basename(alignCacheFile, path.extname(alignCacheFile));
  return path.join(dir, `${base}.env.json`);
}

function ensureAlignCacheLoaded(cacheFile = DEFAULT_CACHE_FILE): void {
  if (loadedAlignCacheFiles.has(cacheFile)) return;
  loadedAlignCacheFiles.add(cacheFile);
  try {
    if (!fs.existsSync(cacheFile)) return;
    const raw = fs.readFileSync(cacheFile, 'utf8');
    const parsed = JSON.parse(raw) as PersistedAlignCacheEntry[];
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

function flushAlignCacheToDisk(cacheFile = DEFAULT_CACHE_FILE): void {
  try {
    const now = Date.now();
    const valid: PersistedAlignCacheEntry[] = [];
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

function packMaskToBase64(mask: Uint8Array): string {
  const bytes = new Uint8Array(Math.ceil(mask.length / 8));
  for (let i = 0; i < mask.length; i++) {
    if (mask[i]) {
      bytes[i >>> 3] |= 1 << (i & 7);
    }
  }
  return Buffer.from(bytes).toString('base64');
}

function unpackMaskFromBase64(b64: string, frameCount: number): Uint8Array {
  const bytes = Buffer.from(b64, 'base64');
  const mask = new Uint8Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    const byteIdx = i >>> 3;
    if (byteIdx < bytes.length && (bytes[byteIdx] & (1 << (i & 7))) !== 0) {
      mask[i] = 1;
    }
  }
  return mask;
}

function serializeEnvelope(
  key: string,
  env: StreamSpeechEnvelope
): PersistedEnvelopeCacheEntry {
  return {
    key,
    expiresAtMs: Date.now() + ALIGN_CACHE_TTL_MS,
    mediaDurationSec: Number(env.mediaDurationSec.toFixed(2)),
    speechDensityPerMin: Number(env.speechDensityPerMin.toFixed(2)),
    win1: {
      startSec: Number(env.win1.startSec.toFixed(3)),
      durationSec: Number(env.win1.durationSec.toFixed(3)),
      frameCount: env.win1.mask.length,
      bitmapBase64: packMaskToBase64(env.win1.mask),
    },
    win2: env.win2
      ? {
          startSec: Number(env.win2.startSec.toFixed(3)),
          durationSec: Number(env.win2.durationSec.toFixed(3)),
          frameCount: env.win2.mask.length,
          bitmapBase64: packMaskToBase64(env.win2.mask),
        }
      : null,
  };
}

function deserializeEnvelope(entry: PersistedEnvelopeCacheEntry): StreamSpeechEnvelope {
  return {
    mediaDurationSec: entry.mediaDurationSec,
    speechDensityPerMin: entry.speechDensityPerMin,
    win1: {
      startSec: entry.win1.startSec,
      durationSec: entry.win1.durationSec,
      mask: unpackMaskFromBase64(entry.win1.bitmapBase64, entry.win1.frameCount),
    },
    win2: entry.win2
      ? {
          startSec: entry.win2.startSec,
          durationSec: entry.win2.durationSec,
          mask: unpackMaskFromBase64(entry.win2.bitmapBase64, entry.win2.frameCount),
        }
      : null,
  };
}

function ensureEnvelopeCacheLoaded(envCacheFile: string): void {
  if (loadedEnvCacheFiles.has(envCacheFile)) return;
  loadedEnvCacheFiles.add(envCacheFile);
  try {
    if (!fs.existsSync(envCacheFile)) return;
    const raw = fs.readFileSync(envCacheFile, 'utf8');
    const parsed = JSON.parse(raw) as PersistedEnvelopeCacheEntry[];
    if (!Array.isArray(parsed)) return;
    const now = Date.now();
    for (const entry of parsed) {
      if (
        entry &&
        typeof entry.key === 'string' &&
        typeof entry.expiresAtMs === 'number' &&
        entry.expiresAtMs > now &&
        entry.win1?.bitmapBase64
      ) {
        envelopeMemoryCache.set(entry.key, entry);
      }
    }
  } catch {
    // non-fatal disk cache read error
  }
}

function flushEnvelopeCacheToDisk(envCacheFile: string): void {
  try {
    const now = Date.now();
    const valid: PersistedEnvelopeCacheEntry[] = [];
    for (const [k, entry] of envelopeMemoryCache.entries()) {
      if (entry.expiresAtMs <= now) {
        envelopeMemoryCache.delete(k);
        continue;
      }
      valid.push(entry);
    }
    const trimmed = valid.slice(-ENVELOPE_CACHE_MAX_ENTRIES);
    fs.writeFileSync(envCacheFile, JSON.stringify(trimmed), 'utf8');
  } catch {
    // non-fatal disk cache write error
  }
}

export function clearAlignmentCacheForTests(): void {
  alignMemoryCache.clear();
  envelopeMemoryCache.clear();
  inFlightAlignments.clear();
  inFlightEnvelopes.clear();
  activeJobs.clear();
  loadedAlignCacheFiles.clear();
  loadedEnvCacheFiles.clear();
}

export function buildStreamEnvelopeCacheKey(streamUrl: string): string {
  const canonicalStream = canonicalizeStreamSourceForKey(streamUrl) || streamUrl.trim();
  return crypto.createHash('sha256').update(canonicalStream).digest('hex').slice(0, 24);
}

export function buildServerAlignCacheKey(
  streamUrl: string,
  subtitleId: string,
  cueHash: string,
  allowSwitch = false
): string {
  const streamHash = buildStreamEnvelopeCacheKey(streamUrl).slice(0, 20);
  const cleanSubId = (subtitleId || 'sub').trim().slice(0, 120);
  return `${streamHash}::${cleanSubId}::${cueHash}::${allowSwitch ? 'sw1' : 'sw0'}`;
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
  const isHls =
    /\.m3u8(\?|$)/i.test(parsedExternal.pathname) ||
    /\/playlist\.m3u8/i.test(parsedExternal.pathname);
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

function parseDurationFromFfmpegStderr(stderr: string): number {
  const m = stderr.match(/Duration:\s*(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/i);
  if (!m) return 0;
  const sec = parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseFloat(m[3]);
  return Number.isFinite(sec) && sec > 0 ? sec : 0;
}

/**
 * Streaming 16 kHz mono s16le accumulator -> 50 ms RMS frame energies.
 */
class PcmFrameRmsAccumulator {
  private carry = Buffer.alloc(0);
  public readonly rmsFrames: number[] = [];

  push(chunk: Buffer): void {
    const data = this.carry.length > 0 ? Buffer.concat([this.carry, chunk]) : chunk;
    let offset = 0;
    while (offset + BYTES_PER_FRAME <= data.length) {
      let sumSq = 0;
      for (let i = 0; i < BYTES_PER_FRAME; i += 2) {
        const sample = data.readInt16LE(offset + i);
        sumSq += sample * sample;
      }
      const rms = Math.sqrt(sumSq / SAMPLES_PER_FRAME) / 32768;
      this.rmsFrames.push(rms);
      offset += BYTES_PER_FRAME;
    }
    this.carry = offset < data.length ? Buffer.from(data.subarray(offset)) : Buffer.alloc(0);
  }
}

/**
 * Computes an adaptive noise-floor threshold over 50 ms RMS frame energies
 * and produces a smoothed binary speech mask.
 */
export function computeSpeechMaskFromRmsFrames(rmsFrames: ArrayLike<number>): {
  mask: Uint8Array;
  activeFrames: number;
  noiseFloor: number;
  threshold: number;
} {
  const len = rmsFrames.length;
  const empty = new Uint8Array(len);
  if (len === 0) {
    return { mask: empty, activeFrames: 0, noiseFloor: 0, threshold: 0 };
  }

  const nonZero: number[] = [];
  for (let i = 0; i < len; i++) {
    const v = rmsFrames[i];
    if (Number.isFinite(v) && v > 1e-6) {
      nonZero.push(v);
    }
  }
  if (nonZero.length < 10) {
    return { mask: empty, activeFrames: 0, noiseFloor: 0, threshold: 0 };
  }

  nonZero.sort((a, b) => a - b);
  const p15 = nonZero[Math.min(nonZero.length - 1, Math.floor(nonZero.length * 0.15))];
  const p92 = nonZero[Math.min(nonZero.length - 1, Math.floor(nonZero.length * 0.92))];
  if (p92 <= 1e-4) {
    return { mask: empty, activeFrames: 0, noiseFloor: p15, threshold: p15 };
  }

  const threshold = Math.min(
    p92 * 0.65,
    Math.max(1e-4, p15 * 2.5, p15 + 0.18 * Math.max(0, p92 - p15))
  );

  const raw = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    if (rmsFrames[i] >= threshold) {
      raw[i] = 1;
    }
  }

  // Smooth <= 100 ms micro-pauses inside speech and strip isolated 50 ms clicks
  const mask = new Uint8Array(raw);
  for (let i = 1; i < len - 1; i++) {
    if (mask[i] === 0 && raw[i - 1] === 1 && (raw[i + 1] === 1 || (i + 2 < len && raw[i + 2] === 1))) {
      mask[i] = 1;
    }
  }
  let activeFrames = 0;
  for (let i = 0; i < len; i++) {
    if (mask[i] === 1) {
      const hasPrev = i > 0 && mask[i - 1] === 1;
      const hasNext = i + 1 < len && mask[i + 1] === 1;
      if (!hasPrev && !hasNext) {
        mask[i] = 0;
      } else {
        activeFrames += 1;
      }
    }
  }

  return { mask, activeFrames, noiseFloor: p15, threshold };
}

function runFfmpegPcmOnUrl(
  upstreamUrl: string,
  headers: Record<string, string>,
  startSec: number,
  durationSec: number
): Promise<{ ok: boolean; rmsFrames: number[]; mediaDurationSec: number }> {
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
      ...(startSec > 0 ? ['-ss', String(startSec)] : []),
      '-i',
      upstreamUrl,
      '-t',
      String(durationSec),
      '-vn',
      '-sn',
      '-dn',
      '-af',
      'highpass=f=220,lowpass=f=3400',
      '-ar',
      String(PCM_SAMPLE_RATE),
      '-ac',
      '1',
      '-f',
      's16le',
      '-acodec',
      'pcm_s16le',
      'pipe:1',
    ];

    const proc = spawn(ffBin, args, {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const acc = new PcmFrameRmsAccumulator();
    let stderr = '';

    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve({
        ok: acc.rmsFrames.length > 40,
        rmsFrames: acc.rmsFrames,
        mediaDurationSec: parseDurationFromFfmpegStderr(stderr),
      });
    }, 35_000);

    proc.stdout.on('data', (chunk: Buffer) => {
      acc.push(chunk);
    });
    proc.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 256_000) {
        stderr += chunk.toString('utf8');
      }
    });
    proc.on('error', () => {
      clearTimeout(timer);
      resolve({ ok: false, rmsFrames: [], mediaDurationSec: 0 });
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        ok: (code === 0 || acc.rmsFrames.length > 80) && acc.rmsFrames.length > 40,
        rmsFrames: acc.rmsFrames,
        mediaDurationSec: parseDurationFromFfmpegStderr(stderr),
      });
    });
  });
}

async function runFfmpegPcmOnHlsSegments(
  segments: Array<{ uri: string; durationSec: number }>,
  initMapUri: string | null,
  mediaBaseUrl: string,
  headers: Record<string, string>,
  maxSec: number
): Promise<{ ok: boolean; rmsFrames: number[] }> {
  if (segments.length === 0) return { ok: false, rmsFrames: [] };
  const ffBin = resolveFfmpegBinary();
  const proc = spawn(
    ffBin,
    [
      '-hide_banner',
      '-i',
      'pipe:0',
      '-t',
      String(maxSec),
      '-vn',
      '-sn',
      '-dn',
      '-af',
      'highpass=f=220,lowpass=f=3400',
      '-ar',
      String(PCM_SAMPLE_RATE),
      '-ac',
      '1',
      '-f',
      's16le',
      '-acodec',
      'pcm_s16le',
      'pipe:1',
    ],
    { shell: false, stdio: ['pipe', 'pipe', 'pipe'] }
  );

  const acc = new PcmFrameRmsAccumulator();
  let pipeClosed = false;
  proc.stdout.on('data', (chunk: Buffer) => {
    acc.push(chunk);
  });
  proc.stderr.on('data', () => {
    // drain stderr to prevent pipe backpressure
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
  }, 35_000);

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

  const ok = (exitCode === 0 || acc.rmsFrames.length > 80) && acc.rmsFrames.length > 40;
  return { ok, rmsFrames: acc.rmsFrames };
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

function computeWindow2Bounds(mediaDurationSec: number): { startSec: number; durationSec: number } | null {
  if (!Number.isFinite(mediaDurationSec) || mediaDurationSec < WINDOW2_MIN_MEDIA_DURATION_SEC) {
    return null;
  }
  const desiredEnd = Math.min(mediaDurationSec, mediaDurationSec * 0.8);
  let startSec = mediaDurationSec * 0.7;
  let durationSec = desiredEnd - startSec;
  if (durationSec < WINDOW2_MIN_DURATION_SEC) {
    startSec = Math.max(WINDOW1_MAX_SEC + 30, Math.min(mediaDurationSec - WINDOW2_MIN_DURATION_SEC, startSec));
    durationSec = Math.min(WINDOW2_MIN_DURATION_SEC, mediaDurationSec - startSec);
  } else if (durationSec > WINDOW2_MAX_DURATION_SEC) {
    durationSec = WINDOW2_MAX_DURATION_SEC;
  }
  if (startSec < WINDOW1_MAX_SEC + 20 || durationSec < 180) {
    return null;
  }
  return { startSec, durationSec };
}

export function buildEnvelopeFromWindowRms(params: {
  win1StartSec: number;
  win1Rms: ArrayLike<number>;
  win2StartSec?: number;
  win2Rms?: ArrayLike<number> | null;
  mediaDurationSec: number;
}): StreamSpeechEnvelope | null {
  const m1 = computeSpeechMaskFromRmsFrames(params.win1Rms);
  if (m1.activeFrames < 10) return null;

  const win1Duration = m1.mask.length * FRAME_SEC;
  let win2: SpeechEnvelopeWindow | null = null;
  let totalSpeechFrames = m1.activeFrames;
  let totalWindowMinutes = Math.max(0.1, win1Duration / 60);

  if (params.win2Rms && params.win2Rms.length > 40 && typeof params.win2StartSec === 'number') {
    const m2 = computeSpeechMaskFromRmsFrames(params.win2Rms);
    if (m2.activeFrames >= 10) {
      const win2Duration = m2.mask.length * FRAME_SEC;
      win2 = {
        startSec: params.win2StartSec,
        durationSec: win2Duration,
        mask: m2.mask,
      };
      totalSpeechFrames += m2.activeFrames;
      totalWindowMinutes += win2Duration / 60;
    }
  }

  // Approximate speech bursts/min (count rising edges in speech mask) as comparable density metric
  let bursts = 0;
  for (let i = 0; i < m1.mask.length; i++) {
    if (m1.mask[i] === 1 && (i === 0 || m1.mask[i - 1] === 0)) bursts += 1;
  }
  if (win2) {
    for (let i = 0; i < win2.mask.length; i++) {
      if (win2.mask[i] === 1 && (i === 0 || win2.mask[i - 1] === 0)) bursts += 1;
    }
  }
  void totalSpeechFrames;
  const speechDensityPerMin = bursts / totalWindowMinutes;

  return {
    win1: {
      startSec: params.win1StartSec,
      durationSec: win1Duration,
      mask: m1.mask,
    },
    win2,
    mediaDurationSec: Math.max(win1Duration, params.mediaDurationSec || win1Duration),
    speechDensityPerMin: Number(speechDensityPerMin.toFixed(2)),
  };
}

async function extractStreamSpeechEnvelope(
  target: ValidatedStreamTarget
): Promise<StreamSpeechEnvelope | null> {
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
    const w1 = await runFfmpegPcmOnUrl(target.upstreamUrl, headers, 0, WINDOW1_MAX_SEC);
    if (!w1.ok) return null;
    const totalDur = Math.max(w1.mediaDurationSec, w1.rmsFrames.length * FRAME_SEC);
    const w2Bounds = computeWindow2Bounds(totalDur);
    let w2Rms: number[] | null = null;
    if (w2Bounds) {
      const w2 = await runFfmpegPcmOnUrl(
        target.upstreamUrl,
        headers,
        w2Bounds.startSec,
        w2Bounds.durationSec
      );
      if (w2.ok) w2Rms = w2.rmsFrames;
    }
    return buildEnvelopeFromWindowRms({
      win1StartSec: 0,
      win1Rms: w1.rmsFrames,
      win2StartSec: w2Bounds?.startSec,
      win2Rms: w2Rms,
      mediaDurationSec: totalDur,
    });
  }

  // HLS playlist inspection: choose lowest-bandwidth variant so audio decoding stays lightweight
  const master = await safeFetchText(target.upstreamUrl, headers, 7000);
  if (!master || !master.text.includes('#EXTM3U')) {
    return null;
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
    const w1 = await runFfmpegPcmOnUrl(mediaBaseUrl, headers, 0, WINDOW1_MAX_SEC);
    if (!w1.ok) return null;
    const totalDur = Math.max(w1.mediaDurationSec, w1.rmsFrames.length * FRAME_SEC);
    const w2Bounds = computeWindow2Bounds(totalDur);
    let w2Rms: number[] | null = null;
    if (w2Bounds) {
      const w2 = await runFfmpegPcmOnUrl(
        mediaBaseUrl,
        headers,
        w2Bounds.startSec,
        w2Bounds.durationSec
      );
      if (w2.ok) w2Rms = w2.rmsFrames;
    }
    return buildEnvelopeFromWindowRms({
      win1StartSec: 0,
      win1Rms: w1.rmsFrames,
      win2StartSec: w2Bounds?.startSec,
      win2Rms: w2Rms,
      mediaDurationSec: totalDur,
    });
  }

  // Parse all HLS segment timestamps so we know exact total runtime & extract Window 1 + Window 2
  const allSegments: Array<{ uri: string; startSec: number; durationSec: number }> = [];
  let initMapUri: string | null = null;
  let nextDur = 0;
  let cursorSec = 0;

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
    const dur = nextDur > 0 ? nextDur : 4;
    allSegments.push({
      uri: new URL(line, mediaBaseUrl).toString(),
      startSec: cursorSec,
      durationSec: dur,
    });
    cursorSec += dur;
    nextDur = 0;
  }

  if (allSegments.length === 0) return null;
  const totalDur = cursorSec;
  const win1Segments = allSegments.filter((s) => s.startSec < WINDOW1_MAX_SEC);
  const w1 = await runFfmpegPcmOnHlsSegments(
    win1Segments,
    initMapUri,
    mediaBaseUrl,
    headers,
    WINDOW1_MAX_SEC
  );
  if (!w1.ok) return null;

  const w2Bounds = computeWindow2Bounds(totalDur);
  let w2StartActual: number | undefined;
  let w2Rms: number[] | null = null;
  if (w2Bounds) {
    const w2Segments = allSegments.filter(
      (s) =>
        s.startSec + s.durationSec >= w2Bounds.startSec &&
        s.startSec < w2Bounds.startSec + w2Bounds.durationSec
    );
    if (w2Segments.length > 0) {
      w2StartActual = w2Segments[0].startSec;
      const w2 = await runFfmpegPcmOnHlsSegments(
        w2Segments,
        initMapUri,
        mediaBaseUrl,
        headers,
        w2Bounds.durationSec + 8
      );
      if (w2.ok) w2Rms = w2.rmsFrames;
    }
  }

  return buildEnvelopeFromWindowRms({
    win1StartSec: 0,
    win1Rms: w1.rmsFrames,
    win2StartSec: w2StartActual,
    win2Rms: w2Rms,
    mediaDurationSec: totalDur,
  });
}

// Lookup table for fast 16-bit population count
const POPCOUNT16 = new Uint8Array(65536);
for (let i = 0; i < 65536; i++) {
  POPCOUNT16[i] = POPCOUNT16[i >> 1] + (i & 1);
}

function popcount32(x: number): number {
  return POPCOUNT16[x & 0xffff] + POPCOUNT16[(x >>> 16) & 0xffff];
}

export function buildCueMask(
  cues: ReadonlyArray<CueInterval>,
  startSec: number,
  frameCount: number
): Uint8Array {
  const mask = new Uint8Array(frameCount);
  if (frameCount <= 0 || cues.length === 0) return mask;
  const endSec = startSec + frameCount * FRAME_SEC;

  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    if (c.end <= startSec) continue;
    if (c.start >= endSec) break;
    const fStart = Math.max(0, Math.floor((c.start - startSec) / FRAME_SEC));
    const fEnd = Math.min(frameCount, Math.ceil((c.end - startSec) / FRAME_SEC));
    for (let k = fStart; k < fEnd; k++) {
      mask[k] = 1;
    }
  }
  return mask;
}

/**
 * Exact 50 ms step bit-packed cross-correlation over integer frame lags [minLagFrames .. maxLagFrames].
 * Convention: mappedCueTime = mediaTime + shiftSec (where shiftSec = lag * 0.05).
 */
export function correlateWindow50ms(
  winMask: Uint8Array,
  winStartSec: number,
  cues: ReadonlyArray<CueInterval>,
  minLagFrames = -MAX_LAG_FRAMES,
  maxLagFrames = MAX_LAG_FRAMES
): { shiftSec: number; score: number } {
  const N = winMask.length;
  if (N < 20 || cues.length === 0 || maxLagFrames < minLagFrames) {
    return { shiftSec: 0, score: 0 };
  }

  let streamOn = 0;
  const wordCount = Math.ceil(N / 32);
  const winWords = new Uint32Array(wordCount);
  for (let i = 0; i < N; i++) {
    if (winMask[i]) {
      streamOn += 1;
      winWords[i >>> 5] |= 1 << (i & 31);
    }
  }
  if (streamOn < 8) {
    return { shiftSec: 0, score: 0 };
  }

  const lagSpan = maxLagFrames - minLagFrames;
  const M = N + lagSpan;
  const cueOriginSec = winStartSec + minLagFrames * FRAME_SEC;
  const subMask = buildCueMask(cues, cueOriginSec, M);

  const subPrefix = new Int32Array(M + 1);
  for (let i = 0; i < M; i++) {
    subPrefix[i + 1] = subPrefix[i] + subMask[i];
  }

  // Pack 32 bit-shifted word views of subMask for O(1)-per-32-frames correlation
  const subWordsLen = Math.ceil(M / 32) + 1;
  const subBitViews: Uint32Array[] = Array.from({ length: 32 }, () => new Uint32Array(subWordsLen));
  for (let b = 0; b < 32; b++) {
    const view = subBitViews[b];
    for (let i = b; i < M; i++) {
      if (subMask[i]) {
        const rel = i - b;
        view[rel >>> 5] |= 1 << (rel & 31);
      }
    }
  }

  let bestScore = 0;
  let bestLag = 0;

  for (let lag = minLagFrames; lag <= maxLagFrames; lag++) {
    const offset = lag - minLagFrames;
    const subOn = subPrefix[offset + N] - subPrefix[offset];
    if (subOn < 5) continue;

    const wordBase = offset >>> 5;
    const bitOff = offset & 31;
    const subWords = subBitViews[bitOff];

    let overlap = 0;
    for (let w = 0; w < wordCount; w++) {
      overlap += popcount32(winWords[w] & subWords[wordBase + w]);
    }
    if (overlap === 0) continue;

    const dice = (2 * overlap) / (streamOn + subOn);
    if (
      dice > bestScore ||
      (Math.abs(dice - bestScore) < 1e-6 && Math.abs(lag) < Math.abs(bestLag))
    ) {
      bestScore = dice;
      bestLag = lag;
    }
  }

  return {
    shiftSec: Number((bestLag * FRAME_SEC).toFixed(3)),
    score: Number(bestScore.toFixed(4)),
  };
}

function speechWeightedCenterSec(win: SpeechEnvelopeWindow): number {
  let sumIdx = 0;
  let cnt = 0;
  for (let i = 0; i < win.mask.length; i++) {
    if (win.mask[i]) {
      sumIdx += i;
      cnt += 1;
    }
  }
  if (cnt === 0) return win.startSec + win.durationSec * 0.5;
  return win.startSec + (sumIdx / cnt) * FRAME_SEC;
}

function pickDensestSlice(win: SpeechEnvelopeWindow, sliceSec: number): SpeechEnvelopeWindow {
  const sliceFrames = Math.round(sliceSec / FRAME_SEC);
  if (win.mask.length <= sliceFrames || sliceFrames < 200) {
    return win;
  }
  const strideFrames = Math.round(15 / FRAME_SEC);
  let bestStart = 0;
  let bestOnes = -1;
  // Prefix sum for O(1) window density checks
  const prefix = new Int32Array(win.mask.length + 1);
  for (let i = 0; i < win.mask.length; i++) {
    prefix[i + 1] = prefix[i] + win.mask[i];
  }
  for (let s = 0; s + sliceFrames <= win.mask.length; s += strideFrames) {
    const ones = prefix[s + sliceFrames] - prefix[s];
    if (ones > bestOnes) {
      bestOnes = ones;
      bestStart = s;
    }
  }
  const tailStart = Math.max(0, win.mask.length - sliceFrames);
  const tailOnes = prefix[win.mask.length] - prefix[tailStart];
  if (tailOnes > bestOnes) {
    bestStart = tailStart;
  }
  return {
    startSec: win.startSec + bestStart * FRAME_SEC,
    durationSec: sliceFrames * FRAME_SEC,
    mask: win.mask.subarray(bestStart, bestStart + sliceFrames),
  };
}

function measureWindowResidualsSec(
  win: SpeechEnvelopeWindow,
  warpedCues: CueInterval[]
): number[] {
  const chunkFrames = Math.round(120 / FRAME_SEC); // 120s sub-windows
  const residuals: number[] = [];
  const checkLagRange = Math.round(6 / FRAME_SEC); // +/- 6s residual window

  for (let startIdx = 0; startIdx < win.mask.length; startIdx += chunkFrames) {
    const endIdx = Math.min(win.mask.length, startIdx + chunkFrames);
    if (endIdx - startIdx < 400) continue; // skip short (< 20s) tail
    const subSlice = win.mask.subarray(startIdx, endIdx);
    let ones = 0;
    for (let i = 0; i < subSlice.length; i++) ones += subSlice[i];
    if (ones < 12) continue;

    const localWinStart = win.startSec + startIdx * FRAME_SEC;
    const localCorr = correlateWindow50ms(
      subSlice,
      localWinStart,
      warpedCues,
      -checkLagRange,
      checkLagRange
    );
    if (localCorr.score >= 0.25) {
      residuals.push(Math.abs(localCorr.shiftSec));
    } else {
      residuals.push(1.5);
    }
  }
  return residuals;
}

interface AlignmentCandidate {
  anchors: AlignmentAnchor[];
  scale: number;
  offsetSec: number;
  score1: number;
  score2: number;
  residualSec: number;
  confidence: number;
}

function finalizeCandidate(
  envelope: StreamSpeechEnvelope,
  cues: ReadonlyArray<CueInterval>,
  initScale: number,
  initOffsetSec: number,
  initAnchors: AlignmentAnchor[]
): AlignmentCandidate {
  let scale = Math.max(0.85, Math.min(1.18, initScale));
  let offsetSec = Number(initOffsetSec.toFixed(3));
  let anchors = initAnchors;

  const warp = (s: number, o: number): CueInterval[] => {
    const inv = 1 / s;
    return cues.map((c) => ({
      start: (c.start - o) * inv,
      end: (c.end - o) * inv,
    }));
  };

  // Refine (scale, offsetSec) locally within +/- 2s at full Window 1 & Window 2
  const refineRange = Math.round(2.5 / FRAME_SEC);
  let wCues = warp(scale, offsetSec);
  const full1 = correlateWindow50ms(
    envelope.win1.mask,
    envelope.win1.startSec,
    wCues,
    -refineRange,
    refineRange
  );

  let score2 = full1.score;
  if (envelope.win2 && envelope.win2.mask.length >= 200) {
    const m1 = speechWeightedCenterSec(envelope.win1);
    const m2 = speechWeightedCenterSec(envelope.win2);
    const full2 = correlateWindow50ms(
      envelope.win2.mask,
      envelope.win2.startSec,
      wCues,
      -refineRange,
      refineRange
    );
    score2 = full2.score;

    if (m2 - m1 >= 120 && full1.score >= 0.3 && full2.score >= 0.3) {
      const c1 = Math.max(0, (m1 + full1.shiftSec) * scale + offsetSec);
      const c2 = Math.max(0, (m2 + full2.shiftSec) * scale + offsetSec);
      if (c2 > c1 + 10) {
        const fit = fitLinearCalibration([
          { media: m1, cue: c1 },
          { media: m2, cue: c2 },
        ]);
        scale = fit.scale;
        offsetSec = fit.offsetSec;
        anchors = fit.anchors;
        wCues = warp(scale, offsetSec);
      }
    } else if (Math.abs(full1.shiftSec) >= FRAME_SEC && full1.score >= 0.3) {
      offsetSec = Number((offsetSec + full1.shiftSec * scale).toFixed(3));
      anchors = anchors.map((a) => ({
        media: a.media,
        cue: Number(Math.max(0, a.media * scale + offsetSec).toFixed(3)),
      }));
      wCues = warp(scale, offsetSec);
    }
  } else if (Math.abs(full1.shiftSec) >= FRAME_SEC && full1.score >= 0.3) {
    offsetSec = Number((offsetSec + full1.shiftSec * scale).toFixed(3));
    anchors = anchors.map((a) => ({
      media: a.media,
      cue: Number(Math.max(0, a.media * scale + offsetSec).toFixed(3)),
    }));
    wCues = warp(scale, offsetSec);
  }

  const final1 = correlateWindow50ms(
    envelope.win1.mask,
    envelope.win1.startSec,
    wCues,
    -20,
    20
  );
  const score1 = Number(final1.score.toFixed(3));

  if (envelope.win2 && envelope.win2.mask.length >= 200) {
    const final2 = correlateWindow50ms(
      envelope.win2.mask,
      envelope.win2.startSec,
      wCues,
      -20,
      20
    );
    score2 = Number(final2.score.toFixed(3));
  } else {
    score2 = score1;
  }

  const chunkResiduals = [
    ...measureWindowResidualsSec(envelope.win1, wCues),
    ...(envelope.win2 ? measureWindowResidualsSec(envelope.win2, wCues) : []),
  ];
  const residualSec =
    chunkResiduals.length > 0
      ? Number(medianNumber(chunkResiduals).toFixed(3))
      : score1 >= ALIGN_SCORE_THRESHOLD
      ? 0.2
      : 1.5;

  const confidence = Number(
    Math.max(
      0.05,
      Math.min(0.99, score1 * 0.8 + Math.max(0, 0.25 - residualSec * 0.25))
    ).toFixed(2)
  );

  return {
    anchors,
    scale,
    offsetSec,
    score1,
    score2,
    residualSec,
    confidence,
  };
}

function candidateRankScore(c: AlignmentCandidate): number {
  const passBonus =
    c.score1 >= ALIGN_SCORE_THRESHOLD && c.residualSec <= ALIGN_RESIDUAL_THRESHOLD_SEC ? 10 : 0;
  return passBonus + c.score1 * 0.65 + c.score2 * 0.35 - c.residualSec * 0.3;
}

/**
 * Finds the best alignment transform `{ anchors, scale, offsetSec, score1, residualSec, confidence }`
 * between an extracted StreamSpeechEnvelope and a subtitle track's cue intervals.
 */
export function alignEnvelopeWithCues(
  envelope: StreamSpeechEnvelope,
  cuesInput: ReadonlyArray<CueInterval>
): {
  anchors: AlignmentAnchor[];
  scale: number;
  offsetSec: number;
  score1: number;
  residualSec: number;
  confidence: number;
} | null {
  const cues = [...cuesInput]
    .filter((c) => Number.isFinite(c.start) && Number.isFinite(c.end) && c.end > c.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);

  if (cues.length < 8 || envelope.win1.mask.length < 40) {
    return null;
  }

  const slice1 = pickDensestSlice(envelope.win1, 90);
  const mediaSlice1 = speechWeightedCenterSec(slice1);
  const mediaWin1 = speechWeightedCenterSec(envelope.win1);
  const hasWin2 = Boolean(envelope.win2 && envelope.win2.mask.length >= 200);
  const slice2 = hasWin2 && envelope.win2 ? pickDensestSlice(envelope.win2, 120) : null;
  const mediaSlice2 = slice2 ? speechWeightedCenterSec(slice2) : 0;
  const mediaWin2 = hasWin2 && envelope.win2 ? speechWeightedCenterSec(envelope.win2) : 0;

  const candidates: AlignmentCandidate[] = [];

  // Fast Path: scale = 1 cross-correlation on Window 1 (-120s..+120s) + narrow Window 2 drift
  const corr1Full = correlateWindow50ms(
    envelope.win1.mask,
    envelope.win1.startSec,
    cues,
    -MAX_LAG_FRAMES,
    MAX_LAG_FRAMES
  );
  candidates.push(
    finalizeCandidate(envelope, cues, 1, corr1Full.shiftSec, [
      {
        media: Number(mediaWin1.toFixed(3)),
        cue: Number(Math.max(0, mediaWin1 + corr1Full.shiftSec).toFixed(3)),
      },
    ])
  );

  if (hasWin2 && envelope.win2 && mediaWin2 - mediaWin1 >= 120) {
    const span = mediaWin2 - mediaWin1;
    // Search Window 2 within +/- max(45s, 3% of span) around Window 1 shift to prevent periodic aliasing
    const shift1Frames = Math.round(corr1Full.shiftSec / FRAME_SEC);
    const narrowDriftFrames = Math.round(Math.max(45, span * 0.03) / FRAME_SEC);
    const corr2Narrow = correlateWindow50ms(
      envelope.win2.mask,
      envelope.win2.startSec,
      cues,
      shift1Frames - narrowDriftFrames,
      shift1Frames + narrowDriftFrames
    );
    if (corr2Narrow.score >= 0.25) {
      const cue1 = Math.max(0, mediaWin1 + corr1Full.shiftSec);
      const cue2 = Math.max(0, mediaWin2 + corr2Narrow.shiftSec);
      if (cue2 > cue1 + 10) {
        const fit = fitLinearCalibration([
          { media: mediaWin1, cue: cue1 },
          { media: mediaWin2, cue: cue2 },
        ]);
        candidates.push(finalizeCandidate(envelope, cues, fit.scale, fit.offsetSec, fit.anchors));
      }
    }
  }

  let best = candidates.reduce((a, b) =>
    candidateRankScore(b) > candidateRankScore(a) ? b : a
  );

  // If Fast Path already yields an unambiguous, crisp fit across windows, return immediately
  if (best.score1 >= 0.55 && best.score2 >= 0.45 && best.residualSec <= 0.25) {
    return {
      anchors: best.anchors,
      scale: best.scale,
      offsetSec: best.offsetSec,
      score1: best.score1,
      residualSec: best.residualSec,
      confidence: best.confidence,
    };
  }

  // Stage 2: Framerate / Stretch hypothesis sweep across cinema ratios + [0.85 .. 1.18] grid
  const cinemaScales = [
    1,
    25 / 23.976,
    23.976 / 25,
    25 / 24,
    24 / 25,
    24 / 23.976,
    23.976 / 24,
  ];
  const sweepScales = [...cinemaScales];
  for (let s = 0.85; s <= 1.1801; s += 0.015) {
    if (!sweepScales.some((existing) => Math.abs(existing - s) < 0.005)) {
      sweepScales.push(Number(s.toFixed(4)));
    }
  }

  const seededHyps: Array<{ scale: number; offsetSec: number; score: number }> = [];
  for (const s of sweepScales) {
    const invS = 1 / s;
    const scaledCues = cues.map((c) => ({ start: c.start * invS, end: c.end * invS }));
    const lagLimit = Math.round(135 / FRAME_SEC);
    const c1 = correlateWindow50ms(
      slice1.mask,
      slice1.startSec,
      scaledCues,
      -lagLimit,
      lagLimit
    );
    if (c1.score >= 0.22) {
      seededHyps.push({
        scale: s,
        offsetSec: c1.shiftSec * s,
        score: c1.score,
      });
    }
  }

  seededHyps.sort((a, b) => b.score - a.score);
  const topHyps = seededHyps.slice(0, 4);

  for (const hyp of topHyps) {
    const invS = 1 / hyp.scale;
    const wCues = cues.map((c) => ({
      start: (c.start - hyp.offsetSec) * invS,
      end: (c.end - hyp.offsetSec) * invS,
    }));

    // Re-center slice1 locally within +/- 5s
    const c1Local = correlateWindow50ms(slice1.mask, slice1.startSec, wCues, -100, 100);
    const cue1 = Math.max(0, (mediaSlice1 + c1Local.shiftSec) * hyp.scale + hyp.offsetSec);

    if (slice2 && mediaSlice2 - mediaSlice1 >= 120) {
      const spanSlice = mediaSlice2 - mediaSlice1;
      const w2LagFrames = Math.round(Math.max(30, spanSlice * 0.03) / FRAME_SEC);
      const c2Local = correlateWindow50ms(
        slice2.mask,
        slice2.startSec,
        wCues,
        -w2LagFrames,
        w2LagFrames
      );
      if (c2Local.score >= 0.22) {
        const cue2 = Math.max(
          0,
          (mediaSlice2 + c2Local.shiftSec) * hyp.scale + hyp.offsetSec
        );
        if (cue2 > cue1 + 10) {
          const fit = fitLinearCalibration([
            { media: mediaSlice1, cue: cue1 },
            { media: mediaSlice2, cue: cue2 },
          ]);
          candidates.push(
            finalizeCandidate(envelope, cues, fit.scale, fit.offsetSec, fit.anchors)
          );
          continue;
        }
      }
    }

    candidates.push(
      finalizeCandidate(envelope, cues, hyp.scale, hyp.offsetSec + c1Local.shiftSec * hyp.scale, [
        { media: Number(mediaSlice1.toFixed(3)), cue: Number(cue1.toFixed(3)) },
      ])
    );
  }

  best = candidates.reduce((a, b) =>
    candidateRankScore(b) > candidateRankScore(a) ? b : a
  );

  return {
    anchors: best.anchors,
    scale: best.scale,
    offsetSec: best.offsetSec,
    score1: best.score1,
    residualSec: best.residualSec,
    confidence: best.confidence,
  };
}

function passesQualityGate(res: { score1: number; residualSec: number } | null): boolean {
  if (!res) return false;
  return res.score1 >= ALIGN_SCORE_THRESHOLD && res.residualSec <= ALIGN_RESIDUAL_THRESHOLD_SEC;
}

function computeCandidatePreAndFitScore(
  envelope: StreamSpeechEnvelope,
  cues: CueInterval[],
  aligned: NonNullable<ReturnType<typeof alignEnvelopeWithCues>>
): number {
  const lastCueEnd = cues.length > 0 ? cues[cues.length - 1].end : 0;
  const dur = envelope.mediaDurationSec;
  let runtimeScore = 0.5;
  if (dur > 60 && lastCueEnd > 60) {
    const diff = Math.abs(lastCueEnd - dur);
    runtimeScore = Math.max(0, 1 - diff / Math.max(90, dur * 0.25));
  }

  const cuesWinSpanMin = Math.max(1, Math.min(dur, lastCueEnd) / 60);
  const cueDensityPerMin = cues.length / cuesWinSpanMin;
  const refDensity = Math.max(2, envelope.speechDensityPerMin);
  const densityScore = Math.max(
    0,
    1 - Math.abs(cueDensityPerMin - refDensity) / Math.max(8, refDensity * 1.5)
  );

  return (
    aligned.score1 * 0.65 +
    runtimeScore * 0.2 +
    densityScore * 0.15 -
    aligned.residualSec * 0.25
  );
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
  candidateSubtitles?: SubtitleTrackOption[];
  allowSwitch?: boolean;
  hasManualAlignment?: boolean;
  skipDnsCheck?: boolean;
  cacheFile?: string;
}

export async function runAudioAlignmentPipeline(
  params: AlignTrackRequest,
  deps?: {
    extractEnvelopeFn?: (
      target: ValidatedStreamTarget
    ) => Promise<StreamSpeechEnvelope | null>;
    fetchCuesFn?: (vttUrl: string) => Promise<CueInterval[]>;
    allowSwitchResolver?: () => Promise<{
      subtitle: SubtitleTrackOption | null;
      subtitles: SubtitleTrackOption[];
    }>;
  }
): Promise<ServerAlignmentResult> {
  const cacheFile = params.cacheFile || DEFAULT_CACHE_FILE;
  const envCacheFile = resolveEnvelopeCacheFile(cacheFile);
  ensureAlignCacheLoaded(cacheFile);
  ensureEnvelopeCacheLoaded(envCacheFile);

  const streamUrl = (params.streamUrl || '').trim();
  const validatedStream = await validateStreamUrlForAlignment(streamUrl, {
    skipDnsCheck: params.skipDnsCheck,
  });
  if (!validatedStream) {
    return {
      status: 'error',
      action: 'unavailable',
      reason: 'invalid_stream_url',
      message: 'تعذّر ضبط الترجمة لهذا المصدر',
    };
  }

  // Resolve primary dialogue cues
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
      message: 'تعذّر ضبط الترجمة لهذا المصدر',
    };
  }

  const cueHash = computeSubHash(cues);
  const subKey = (params.subtitleId || params.rawUrl || params.vttUrl || 'track').trim();
  const allowSwitch = Boolean(params.allowSwitch && !params.hasManualAlignment);
  const cacheKey = buildServerAlignCacheKey(streamUrl, subKey, cueHash, allowSwitch);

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

  const getOrExtractEnvelope = async (): Promise<StreamSpeechEnvelope | null> => {
    const envKey = buildStreamEnvelopeCacheKey(streamUrl);
    const cachedEnv = envelopeMemoryCache.get(envKey);
    if (cachedEnv && cachedEnv.expiresAtMs > Date.now()) {
      return deserializeEnvelope(cachedEnv);
    }
    const existingEnvFlight = inFlightEnvelopes.get(envKey);
    if (existingEnvFlight) {
      return existingEnvFlight;
    }

    const p = (async () => {
      const env = deps?.extractEnvelopeFn
        ? await deps.extractEnvelopeFn(validatedStream)
        : await extractStreamSpeechEnvelope(validatedStream);
      if (env) {
        if (envelopeMemoryCache.size >= ENVELOPE_CACHE_MAX_ENTRIES) {
          const oldest = envelopeMemoryCache.keys().next().value;
          if (oldest) envelopeMemoryCache.delete(oldest);
        }
        envelopeMemoryCache.set(envKey, serializeEnvelope(envKey, env));
        flushEnvelopeCacheToDisk(envCacheFile);
      }
      return env;
    })();

    inFlightEnvelopes.set(envKey, p);
    try {
      return await p;
    } finally {
      inFlightEnvelopes.delete(envKey);
    }
  };

  const workPromise = (async (): Promise<ServerAlignmentResult> => {
    const envelope = await getOrExtractEnvelope();
    if (!envelope) {
      return {
        status: 'error',
        action: 'unavailable',
        reason: 'audio_unreachable',
        message: 'تعذّر ضبط الترجمة لهذا المصدر',
      };
    }

    const primary = alignEnvelopeWithCues(envelope, cues);
    if (primary && passesQualityGate(primary)) {
      const coreResult: Omit<ServerAlignmentDoneResult, 'cached'> = {
        status: 'done',
        anchors: primary.anchors,
        scale: primary.scale,
        offsetSec: primary.offsetSec,
        confidence: primary.confidence,
        residualSec: primary.residualSec,
        score1: primary.score1,
        analyzedDurationSec: Number(envelope.mediaDurationSec.toFixed(1)),
        cueHash,
        action: 'aligned',
        switchedSubtitle: false,
        message: `متزامن تلقائياً · انحراف ±${primary.residualSec.toFixed(1)} ث`,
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
      flushAlignCacheToDisk(cacheFile);

      return { ...coreResult, cached: false };
    }

    // Current track did NOT pass threshold (score1 < 0.35 or residualSec > 0.4).
    // Automatically evaluate candidate tracks using the already-cached stream speech envelope.
    if (allowSwitch) {
      let candidates: SubtitleTrackOption[] = Array.isArray(params.candidateSubtitles)
        ? params.candidateSubtitles
        : [];
      let resolverTracks: SubtitleTrackOption[] = [];
      if (candidates.length === 0 && deps?.allowSwitchResolver) {
        const resolved = await deps.allowSwitchResolver();
        resolverTracks = Array.isArray(resolved.subtitles) ? resolved.subtitles : [];
        candidates = resolverTracks;
      }

      const filteredCandidates = candidates
        .filter(
          (t) =>
            t &&
            !t.isNaturalAlt &&
            Boolean(t.rawUrl || t.vttUrl) &&
            t.id !== params.subtitleId &&
            (!params.vttUrl || t.vttUrl !== params.vttUrl) &&
            (!params.rawUrl || t.rawUrl !== params.rawUrl)
        )
        .slice(0, 10);

      let bestWinner: {
        track: SubtitleTrackOption;
        aligned: NonNullable<ReturnType<typeof alignEnvelopeWithCues>>;
        cues: CueInterval[];
        compositeScore: number;
      } | null = null;

      const fetchFn = deps?.fetchCuesFn || fetchExternalVttCues;
      const BATCH_SIZE = 4;
      for (let i = 0; i < filteredCandidates.length; i += BATCH_SIZE) {
        const batch = filteredCandidates.slice(i, i + BATCH_SIZE);
        const evaluated = await Promise.all(
          batch.map(async (track) => {
            try {
              const candCues = await fetchFn(track.rawUrl || track.vttUrl);
              if (candCues.length < 8) return null;
              const candAligned = alignEnvelopeWithCues(envelope, candCues);
              if (!candAligned || !passesQualityGate(candAligned)) return null;
              const compositeScore = computeCandidatePreAndFitScore(
                envelope,
                candCues,
                candAligned
              );
              return { track, aligned: candAligned, cues: candCues, compositeScore };
            } catch {
              return null;
            }
          })
        );

        for (const item of evaluated) {
          if (!item) continue;
          if (!bestWinner || item.compositeScore > bestWinner.compositeScore) {
            bestWinner = item;
          }
        }
      }

      if (bestWinner) {
        const winnerCueHash = computeSubHash(bestWinner.cues);
        const coreResult: Omit<ServerAlignmentDoneResult, 'cached'> = {
          status: 'done',
          anchors: bestWinner.aligned.anchors,
          scale: bestWinner.aligned.scale,
          offsetSec: bestWinner.aligned.offsetSec,
          confidence: bestWinner.aligned.confidence,
          residualSec: bestWinner.aligned.residualSec,
          score1: bestWinner.aligned.score1,
          analyzedDurationSec: Number(envelope.mediaDurationSec.toFixed(1)),
          cueHash: winnerCueHash,
          action: 'switched',
          switchedSubtitle: true,
          subtitle: bestWinner.track,
          ...(resolverTracks.length > 0 ? { subtitles: resolverTracks } : {}),
          message: 'تم اختيار ترجمة متوافقة مع هذا المصدر',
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
        flushAlignCacheToDisk(cacheFile);

        return { ...coreResult, cached: false };
      }
    }

    return {
      status: 'error',
      action: 'unavailable',
      reason: 'no_matching_track',
      message: 'تعذّر ضبط الترجمة لهذا المصدر',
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
        message: 'تعذّر ضبط الترجمة لهذا المصدر',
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
