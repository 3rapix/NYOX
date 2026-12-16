import 'dotenv/config';
import express from 'express';
import { Readable } from 'node:stream';
import { gunzipSync, inflateRawSync } from 'node:zlib';
import {
  MediaNotFoundError,
  discoverBestBackupServers,
  discoverMedia,
  fetchRemainingSeasons,
  findSubtitlesForMedia,
  findWatchSourcesWithStatus,
  generateNaturalArabicVtt,
  getCachedTranslatedVtt,
} from './mediaDiscovery.ts';
import {
  getResyncJobStatus,
  startOrAwaitResyncJob,
} from './subtitleAligner.ts';
import type { MediaType, SubtitleTrackOption } from '../src/types/media.ts';
import {
  cleanSubtitleCueText,
  decodeSubtitleBuffer,
  isSubtitlePromoOrAdBlock,
} from '../src/lib/subtitleSanitizer.ts';
import {
  createRateLimiter,
  registerAuthAndAdminRoutes,
  requireVerifiedMediaSession,
  requireVerifiedStreamCookie,
  sanitizePayloadMiddleware,
  securityHeadersMiddleware,
  verifyCsrfMiddleware,
} from './authSecurity.ts';
import {
  buildStreamProxyUrl,
  isAllowedStreamUpstream,
  parseSafeExternalHttpUrl,
} from './streamAllowlist.ts';

export { parseSafeExternalHttpUrl };

// Pure-Node CRC32 + uncompressed ZIP builder for NYXO Chrome Extension download
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function createZipBuffer(files: Array<{ name: string; content: string }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, 'utf8');
    const dataBuf = Buffer.from(file.content, 'utf8');
    const crc = crc32(dataBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(dataBuf.length, 18);
    localHeader.writeUInt32LE(dataBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, dataBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(dataBuf.length, 20);
    centralHeader.writeUInt32LE(dataBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + dataBuf.length;
  }

  const centralSize = centralParts.reduce((acc, b) => acc + b.length, 0);
  const endRecord = Buffer.alloc(22);
  endRecord.writeUInt32LE(0x06054b50, 0);
  endRecord.writeUInt16LE(0, 4);
  endRecord.writeUInt16LE(0, 6);
  endRecord.writeUInt16LE(files.length, 8);
  endRecord.writeUInt16LE(files.length, 10);
  endRecord.writeUInt32LE(centralSize, 12);
  endRecord.writeUInt32LE(offset, 16);
  endRecord.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, endRecord]);
}

// Shared upstream host allowlist and safe URL/port validator live in ./streamAllowlist.ts.

class PayloadTooLargeError extends Error {
  constructor() {
    super('Upstream payload exceeded size limit');
  }
}

async function readResponseBufferCapped(upstream: Response, maxBytes: number): Promise<Buffer> {
  const cLen = Number(upstream.headers.get('content-length') || 0);
  if (Number.isFinite(cLen) && cLen > maxBytes) {
    throw new PayloadTooLargeError();
  }
  if (!upstream.body) {
    return Buffer.alloc(0);
  }
  const reader = upstream.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new PayloadTooLargeError();
        }
        chunks.push(Buffer.from(value));
      }
    }
    return Buffer.concat(chunks, total);
  } finally {
    reader.releaseLock();
  }
}

function rewriteM3u8Playlist(playlistText: string, baseUrl: string, refererUrl: string): string {
  const resolveAbs = (rawTarget: string): string => {
    try {
      return new URL(rawTarget.trim(), baseUrl).toString().split('#')[0];
    } catch {
      return rawTarget.trim();
    }
  };
  const wrapProxyUrl = (rawTarget: string): string =>
    buildStreamProxyUrl('hls', resolveAbs(rawTarget), refererUrl);

  const lines = playlistText.replace(/\r\n?/g, '\n').split('\n');
  const segmentAbsUrls = new Set<string>();
  for (const l of lines) {
    const t = l.trim();
    if (t && !t.startsWith('#')) {
      segmentAbsUrls.add(resolveAbs(t));
    }
  }

  return lines
    .filter((line) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('#EXT-X-MAP')) {
        const uriMatch = trimmed.match(/URI=(["'])([^"']+)\1/i);
        if (uriMatch && segmentAbsUrls.has(resolveAbs(uriMatch[2]))) {
          // Upstream template mis-emitted first MPEG-TS chunk as EXT-X-MAP init segment; drop so hls.js parses MPEG-TS directly
          return false;
        }
      }
      return true;
    })
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        return line.replace(/URI=(["'])([^"']+)\1/gi, (_m, q, uri) => `URI=${q}${wrapProxyUrl(uri)}${q}`);
      }
      return wrapProxyUrl(trimmed);
    })
    .join('\n');
}

export function createApiApp(): express.Express {
  const app = express();
  app.set('trust proxy', 1);
  app.use(securityHeadersMiddleware);
  app.use(express.json({ limit: '512kb' }));

  const globalApiLimiter = createRateLimiter({
    name: 'api_global',
    windowMs: 60_000,
    maxRequests: 900,
  });
  const mediaApiLimiter = createRateLimiter({
    name: 'media_discovery',
    windowMs: 60_000,
    maxRequests: 150,
    blockDurationMs: 25_000,
    keyFn: (req) => {
      const uid = (req as express.Request & { nyxoAuth?: { uid?: string } }).nyxoAuth?.uid;
      return uid ? `uid:${uid}` : `ip:${req.ip || 'unknown'}`;
    },
  });
  const streamLimiter = createRateLimiter({
    name: 'stream_proxy',
    windowMs: 60_000,
    maxRequests: 900,
    keyFn: (req) => {
      const uid = (req as express.Request & { nyxoAuth?: { uid?: string } }).nyxoAuth?.uid;
      return uid ? `uid:${uid}` : `ip:${req.ip || 'unknown'}`;
    },
  });

  app.use('/api', globalApiLimiter, sanitizePayloadMiddleware, verifyCsrfMiddleware);

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, app: 'NYXO' });
  });

  registerAuthAndAdminRoutes(app);

  app.use('/api/media', requireVerifiedMediaSession, mediaApiLimiter);

  app.post('/api/media/discover', async (req, res) => {
    try {
      const query = typeof req.body?.query === 'string' ? req.body.query.trim().slice(0, 300) : '';
      const details = typeof req.body?.details === 'string' ? req.body.details.trim().slice(0, 300) : '';
      const rawType = typeof req.body?.preferredType === 'string' ? req.body.preferredType.trim() : '';
      const preferredType = (['movie', 'series', 'anime', 'cartoon'].includes(rawType)
        ? rawType
        : undefined) as MediaType | undefined;
      const anilistId =
        typeof req.body?.anilistId === 'number' && Number.isInteger(req.body.anilistId) && req.body.anilistId > 0 && req.body.anilistId < 100_000_000
          ? req.body.anilistId
          : undefined;
      const excludeIds = Array.isArray(req.body?.excludeIds)
        ? req.body.excludeIds
            .filter((x: unknown) => typeof x === 'string' || typeof x === 'number')
            .map((x: string | number) => String(x).slice(0, 64))
            .slice(0, 25)
        : [];
      if (!query && !anilistId) {
        res.status(400).json({ error: 'يرجى كتابة اسم الفيلم أو المسلسل أو الأنمي أو لصق الرابط.' });
        return;
      }
      const data = await discoverMedia(query, {
        anilistId,
        excludeIds,
        details: details || undefined,
        preferredType,
      });
      res.json(data);
    } catch (error) {
      if (error instanceof MediaNotFoundError) {
        res.status(404).json({ notFound: true, error: error.message });
        return;
      }
      console.error('Discover error:', error);
      res.status(500).json({ error: 'تعذر البحث عن المحتوى حالياً. حاول مرة أخرى.' });
    }
  });

  app.post('/api/media/fetch-all-seasons', async (req, res) => {
    try {
      const title = typeof req.body?.title === 'string' ? req.body.title.trim().slice(0, 200) : '';
      const rawType = typeof req.body?.mediaType === 'string' ? req.body.mediaType.trim() : 'series';
      const mediaType = (['movie', 'series', 'anime', 'cartoon'].includes(rawType) ? rawType : 'series') as MediaType;
      const rawImdb = typeof req.body?.imdbId === 'string' ? req.body.imdbId.trim() : '';
      const imdbId = /^tt\d{4,12}$/i.test(rawImdb) ? rawImdb : '';
      const rawTmdb = typeof req.body?.tmdbId === 'string' ? req.body.tmdbId.trim() : '';
      const tmdbId = /^\d{1,12}$/.test(rawTmdb) ? rawTmdb : '';
      const existingSeasonNumbers = Array.isArray(req.body?.existingSeasonNumbers)
        ? req.body.existingSeasonNumbers
            .slice(0, 120)
            .map((n: unknown) => Number(n))
            .filter((n: number) => Number.isInteger(n) && n > 0 && n <= 200)
        : [1];
      const subtitleLanguage =
        typeof req.body?.subtitleLanguage === 'string'
          ? req.body.subtitleLanguage.trim().slice(0, 60)
          : 'مترجم للعربية';

      if (!title) {
        res.status(400).json({ error: 'Title is required' });
        return;
      }
      const seasons = await fetchRemainingSeasons({
        title,
        mediaType,
        imdbId,
        tmdbId,
        existingSeasonNumbers,
        subtitleLanguage,
        includeExisting: Boolean(req.body?.includeExisting),
      });
      res.json({ seasons });
    } catch (error) {
      console.error('Fetch all seasons error:', error);
      res.status(500).json({ error: 'تعذر جلب باقي المواسم حالياً.' });
    }
  });

  app.post('/api/media/find-sources', async (req, res) => {
    try {
      const title = typeof req.body?.title === 'string' ? req.body.title.trim().slice(0, 200) : '';
      if (!title) {
        res.status(400).json({ error: 'Title is required' });
        return;
      }
      const rawType = typeof req.body?.mediaType === 'string' ? req.body.mediaType.trim() : 'series';
      const mediaType = (['movie', 'series', 'anime', 'cartoon'].includes(rawType) ? rawType : 'series') as MediaType;
      const rawImdb = typeof req.body?.imdbId === 'string' ? req.body.imdbId.trim() : '';
      const imdbId = /^tt\d{4,12}$/i.test(rawImdb) ? rawImdb : '';
      const rawTmdb = typeof req.body?.tmdbId === 'string' ? req.body.tmdbId.trim() : '';
      const tmdbId = /^\d{1,12}$/.test(rawTmdb) ? rawTmdb : '';
      const rawSeason = Number(req.body?.seasonNumber);
      const seasonNumber = Number.isFinite(rawSeason) ? Math.max(1, Math.min(200, Math.trunc(rawSeason))) : 1;
      const rawEp = Number(req.body?.episodeNumber);
      const episodeNumber = Number.isFinite(rawEp) ? Math.max(1, Math.min(2500, Math.trunc(rawEp))) : 1;

      const result = await findWatchSourcesWithStatus({
        title,
        mediaType,
        imdbId,
        tmdbId,
        externalId: typeof req.body?.externalId === 'string' ? req.body.externalId.trim().slice(0, 64) : undefined,
        anilistId:
          typeof req.body?.anilistId === 'number' && Number.isInteger(req.body.anilistId) && req.body.anilistId > 0
            ? req.body.anilistId
            : undefined,
        anilistEpisode:
          typeof req.body?.anilistEpisode === 'number' && Number.isInteger(req.body.anilistEpisode) && req.body.anilistEpisode > 0 && req.body.anilistEpisode <= 2500
            ? req.body.anilistEpisode
            : undefined,
        seasonNumber,
        episodeNumber,
        subtitleLanguage:
          typeof req.body?.subtitleLanguage === 'string' ? req.body.subtitleLanguage.trim().slice(0, 60) : 'مترجم للعربية',
        preferredLang: typeof req.body?.preferredLang === 'string' ? req.body.preferredLang.trim().slice(0, 12) : 'ar',
        isArabicOrigin:
          typeof req.body?.isArabicOrigin === 'boolean' ? req.body.isArabicOrigin : undefined,
        originalLanguage:
          typeof req.body?.originalLanguage === 'string' ? req.body.originalLanguage.trim().slice(0, 12) : undefined,
      });
      res.json({ sources: result.sources, upstreamFailed: result.upstreamFailed });
    } catch (error) {
      console.error('Find sources error:', error);
      res.status(502).json({ error: 'تعذر الاتصال بمزود المصادر.', upstreamFailed: true, sources: [] });
    }
  });

  app.post('/api/media/discover-backup-servers', async (_req, res) => {
    const sources = await discoverBestBackupServers();
    res.json({ sources });
  });

  app.post('/api/media/subtitles', async (req, res) => {
    try {
      const rawImdb = typeof req.body?.imdbId === 'string' ? req.body.imdbId.trim() : '';
      const imdbId = /^tt\d{4,12}$/i.test(rawImdb) ? rawImdb : '';
      const rawTmdb = typeof req.body?.tmdbId === 'string' ? req.body.tmdbId.trim() : '';
      const tmdbId = /^\d{1,12}$/.test(rawTmdb) ? rawTmdb : '';
      const title = typeof req.body?.title === 'string' ? req.body.title.trim().slice(0, 200) : '';
      const rawType = typeof req.body?.mediaType === 'string' ? req.body.mediaType.trim() : 'movie';
      const mediaType = (['movie', 'series', 'anime', 'cartoon'].includes(rawType) ? rawType : 'movie') as MediaType;
      const rawSeason = Number(req.body?.seasonNumber);
      const seasonNumber = Number.isFinite(rawSeason) ? Math.max(1, Math.min(200, Math.trunc(rawSeason))) : 1;
      const rawEp = Number(req.body?.episodeNumber);
      const episodeNumber = Number.isFinite(rawEp) ? Math.max(1, Math.min(2500, Math.trunc(rawEp))) : 1;
      const preferredLang =
        typeof req.body?.preferredLang === 'string' ? req.body.preferredLang.trim().slice(0, 12) : 'ar';

      const subtitles = await findSubtitlesForMedia({
        imdbId,
        tmdbId,
        title,
        mediaType,
        seasonNumber,
        episodeNumber,
        preferredLang,
      });
      res.json({ subtitles });
    } catch (error) {
      console.error('Subtitles lookup error:', error);
      res.json({ subtitles: [] });
    }
  });

  app.post('/api/media/subtitles/resync', async (req, res) => {
    try {
      const uid =
        (req as express.Request & { nyxoAuth?: { uid?: string } }).nyxoAuth?.uid || 'anon';
      const imdbId = typeof req.body?.imdbId === 'string' ? req.body.imdbId.trim() : '';
      const tmdbId = typeof req.body?.tmdbId === 'string' ? req.body.tmdbId.trim() : '';
      const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
      const mediaId = typeof req.body?.mediaId === 'string' ? req.body.mediaId.trim() : '';
      const mediaType = (req.body?.mediaType || 'movie') as MediaType;
      const seasonNumber = req.body?.seasonNumber ? Number(req.body.seasonNumber) : 1;
      const episodeNumber = req.body?.episodeNumber ? Number(req.body.episodeNumber) : 1;
      const preferredLang =
        typeof req.body?.preferredLang === 'string' ? req.body.preferredLang : 'ar';
      const subtitleId =
        typeof req.body?.subtitleId === 'string' ? req.body.subtitleId.trim() : '';
      const currentVttUrl =
        typeof req.body?.vttUrl === 'string'
          ? req.body.vttUrl.trim()
          : typeof req.body?.currentVttUrl === 'string'
          ? req.body.currentVttUrl.trim()
          : '';
      const currentRawUrl =
        typeof req.body?.rawUrl === 'string'
          ? req.body.rawUrl.trim()
          : typeof req.body?.currentRawUrl === 'string'
          ? req.body.currentRawUrl.trim()
          : '';
      const streamUrl =
        typeof req.body?.streamUrl === 'string'
          ? req.body.streamUrl.trim()
          : typeof req.body?.sourceUrl === 'string'
          ? req.body.sourceUrl.trim()
          : '';
      const allowSwitch = req.body?.allowSwitch === true;
      const hasManualAlignment = req.body?.hasManualAlignment === true;
      const cueStarts = Array.isArray(req.body?.cueStarts)
        ? req.body.cueStarts
            .filter((n: unknown): n is number => typeof n === 'number' && Number.isFinite(n))
            .slice(0, 6000)
        : undefined;
      const cueIntervals = Array.isArray(req.body?.cueIntervals)
        ? req.body.cueIntervals
            .filter(
              (c: unknown): c is { start: number; end: number } =>
                Boolean(
                  c &&
                    typeof c === 'object' &&
                    typeof (c as { start?: unknown }).start === 'number' &&
                    typeof (c as { end?: unknown }).end === 'number'
                )
            )
            .slice(0, 6000)
        : undefined;

      const candidateSubtitles = Array.isArray(req.body?.candidateSubtitles)
        ? (req.body.candidateSubtitles as unknown[])
            .filter(
              (item): item is SubtitleTrackOption =>
                Boolean(
                  item &&
                    typeof item === 'object' &&
                    typeof (item as { id?: unknown }).id === 'string' &&
                    typeof (item as { vttUrl?: unknown }).vttUrl === 'string'
                )
            )
            .slice(0, 15)
        : undefined;

      const result = await startOrAwaitResyncJob(
        {
          uid,
          mediaId,
          imdbId,
          tmdbId,
          title,
          mediaType,
          seasonNumber,
          episodeNumber,
          preferredLang,
          subtitleId,
          vttUrl: currentVttUrl,
          rawUrl: currentRawUrl,
          streamUrl,
          cueStarts,
          cueIntervals,
          candidateSubtitles,
          allowSwitch,
          hasManualAlignment,
        },
        allowSwitch && !hasManualAlignment
          ? {
              allowSwitchResolver: async () => {
                const tracks = await findSubtitlesForMedia({
                  imdbId,
                  tmdbId,
                  title,
                  mediaType,
                  seasonNumber,
                  episodeNumber,
                  preferredLang,
                });
                return { subtitle: null, subtitles: tracks };
              },
            }
          : undefined
      );

      if (result.status === 'pending') {
        res.status(202).json(result);
        return;
      }
      res.json(result);
    } catch (error) {
      console.error('Subtitle resync error:', error);
      res.status(500).json({
        status: 'error',
        action: 'unavailable',
        reason: 'audio_unreachable',
        message: 'تعذر فحص مزامنة الترجمة حالياً. حاول مجدداً.',
      });
    }
  });

  app.get('/api/media/subtitles/resync/status', (req, res) => {
    const uid =
      (req as express.Request & { nyxoAuth?: { uid?: string } }).nyxoAuth?.uid || 'anon';
    const jobId = typeof req.query.jobId === 'string' ? req.query.jobId.trim() : '';
    const status = getResyncJobStatus(jobId, uid);
    if (status.status === 'not_found') {
      res.status(404).json({ error: 'طلب المزامنة غير موجود أو انتهت صلاحيته.' });
      return;
    }
    res.json(status);
  });

  // Short-TTL cache for rewritten .m3u8 playlists to keep ABR/seek transitions instant
  const m3u8PlaylistCache = new Map<string, { body: string; expiresAt: number }>();

  const fetchUpstreamWithRetry = async (
    url: string,
    headers: Record<string, string>,
    timeoutMs = 15000
  ): Promise<{ response: Response; finalUrl: string }> => {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        let currentUrl = url;
        for (let hop = 0; hop <= 4; hop++) {
          if (!parseSafeExternalHttpUrl(currentUrl)) {
            throw new Error('Blocked unsafe redirect URL');
          }
          const hopHeaders =
            hop === 0
              ? headers
              : {
                  'User-Agent': headers['User-Agent'] || 'Mozilla/5.0',
                  Accept: headers.Accept || '*/*',
                  ...(headers.Range ? { Range: headers.Range } : {}),
                };
          const res = await fetch(currentUrl, {
            signal: AbortSignal.timeout(timeoutMs),
            headers: hopHeaders,
            redirect: 'manual',
          });
          if (res.status >= 300 && res.status < 400) {
            const loc = res.headers.get('location');
            if (!loc || hop === 4) {
              throw new Error('Too many redirects');
            }
            const nextResolved = new URL(loc, currentUrl).toString();
            if (!parseSafeExternalHttpUrl(nextResolved)) {
              throw new Error('Blocked unsafe redirect target');
            }
            await res.body?.cancel().catch(() => {});
            currentUrl = nextResolved;
            continue;
          }
          if ((res.status === 502 || res.status === 503 || res.status === 504) && attempt === 0) {
            await res.body?.cancel().catch(() => {});
            await new Promise((r) => setTimeout(r, 180));
            break;
          }
          return { response: res, finalUrl: currentUrl };
        }
      } catch (err) {
        lastErr = err;
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 180));
        }
      }
    }
    throw lastErr || new Error('Upstream request failed');
  };

  const stripSpoofedImageHeaderFromTs = (chunk: Buffer): Buffer => {
    // Hosts like 2vcdn / tik / dcloud prepend fake 1x1 PNG/WEBP/GIF/JPEG headers before MPEG-TS (0x47...0x47) or fMP4 boxes
    if (chunk.length < 32) return chunk;
    const isFakePng = chunk[0] === 0x89 && chunk[1] === 0x50 && chunk[2] === 0x4e && chunk[3] === 0x47;
    const isFakeWebp = chunk[0] === 0x52 && chunk[1] === 0x49 && chunk[2] === 0x46 && chunk[3] === 0x46;
    const isFakeGif = chunk[0] === 0x47 && chunk[1] === 0x49 && chunk[2] === 0x46 && chunk[3] === 0x38;
    const isFakeJpg = chunk[0] === 0xff && chunk[1] === 0xd8 && chunk[2] === 0xff;
    if (!isFakePng && !isFakeWebp && !isFakeGif && !isFakeJpg) {
      return chunk;
    }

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
  };

  const resolveMediaSegmentContentType = (cleanedFirstChunk: Buffer, upstreamCt: string): string => {
    if (cleanedFirstChunk.length >= 8) {
      const box = cleanedFirstChunk.subarray(4, 8).toString('ascii');
      if (box === 'ftyp' || box === 'moof' || box === 'styp' || box === 'sidx') {
        return 'video/mp4';
      }
      if (cleanedFirstChunk[0] === 0x47) {
        return 'video/mp2t';
      }
    }
    const lower = upstreamCt.toLowerCase();
    if (lower.startsWith('video/') || lower.startsWith('audio/')) {
      return upstreamCt;
    }
    return 'video/mp2t';
  };

  app.use('/api/stream', requireVerifiedStreamCookie, streamLimiter);
  app.use('/api/subtitles', requireVerifiedStreamCookie, streamLimiter);

  // Same-origin HLS (.m3u8) & segment proxy so native HTML5 <video> plays directly inside any sandboxed iframe or Brave browser
  app.get('/api/stream/hls', async (req, res) => {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url.trim() : '';
    const rawRef = typeof req.query.ref === 'string' ? req.query.ref.trim() : 'https://player.vidzee.wtf/';

    const parsedUrl = parseSafeExternalHttpUrl(rawUrl);
    if (!parsedUrl) {
      res.status(400).json({ error: 'Invalid stream URL' });
      return;
    }
    const hostGrant = typeof req.query.hg === 'string' ? req.query.hg.trim() : '';
    if (!isAllowedStreamUpstream(parsedUrl.hostname, hostGrant)) {
      res.status(403).json({
        error: `Upstream host "${parsedUrl.hostname}" is not allowed`,
        rejectedHost: parsedUrl.hostname,
      });
      return;
    }

    const parsedRef = parseSafeExternalHttpUrl(rawRef);
    const referer = parsedRef ? parsedRef.toString() : 'https://player.vidzee.wtf/';
    const origin = parsedRef ? parsedRef.origin : 'https://player.vidzee.wtf';

    const cacheKey = `${parsedUrl.toString()}::${referer}`;
    const hasRange = typeof req.headers.range === 'string' && Boolean(req.headers.range);
    if (!hasRange) {
      const cached = m3u8PlaylistCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cache-Control', 'no-store');
        res.status(200).send(cached.body);
        return;
      }
    }

    const upstreamHeaders: Record<string, string> = {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
      Referer: referer,
      Origin: origin,
      Accept: '*/*',
    };
    if (hasRange && typeof req.headers.range === 'string') {
      upstreamHeaders.Range = req.headers.range;
    }

    try {
      const { response: upstream, finalUrl } = await fetchUpstreamWithRetry(
        parsedUrl.toString(),
        upstreamHeaders,
        15000
      );

      if (!upstream.ok && upstream.status !== 206) {
        res.status(upstream.status >= 400 && upstream.status < 600 ? upstream.status : 502).send('Upstream stream error');
        return;
      }

      const contentType = (upstream.headers.get('content-type') || '').toLowerCase();
      const contentLen = Number(upstream.headers.get('content-length') || 0);
      const isKnownBinarySegment =
        contentType.startsWith('video/') ||
        contentType.startsWith('audio/') ||
        contentType.startsWith('image/') ||
        /\.(ts|m4s|mp4|aac|mp3|key|webp|png|jpg|jpeg)(\?|$)/i.test(parsedUrl.pathname) ||
        contentLen > 2 * 1024 * 1024;

      const mightBePlaylist =
        !isKnownBinarySegment &&
        (contentType.includes('mpegurl') ||
          contentType.includes('m3u8') ||
          contentType.includes('text/') ||
          contentType === '' ||
          contentType === 'application/octet-stream' ||
          /\.m3u8(\?|$)/i.test(parsedUrl.pathname) ||
          /\/cdn\//i.test(parsedUrl.pathname));

      if (mightBePlaylist) {
        const rawBuf = await readResponseBufferCapped(upstream, 6 * 1024 * 1024);
        const headSample = rawBuf.subarray(0, 64).toString('utf8').replace(/^\uFEFF/, '').trimStart();

        if (headSample.startsWith('#EXTM3U')) {
          const rewritten = rewriteM3u8Playlist(rawBuf.toString('utf8'), finalUrl || parsedUrl.toString(), referer);
          if (m3u8PlaylistCache.size > 120) {
            const firstKey = m3u8PlaylistCache.keys().next().value;
            if (firstKey) m3u8PlaylistCache.delete(firstKey);
          }
          m3u8PlaylistCache.set(cacheKey, { body: rewritten, expiresAt: Date.now() + 60_000 });
          res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
          res.setHeader('Access-Control-Allow-Origin', '*');
          res.setHeader('Cache-Control', 'no-store');
          res.status(200).send(rewritten);
          return;
        }

        // Reject HTML error / anti-bot pages from being fed to hls.js as binary segments
        if (/^<(?:!doctype|html|head|body)/i.test(headSample)) {
          res.status(502).send('Upstream returned HTML instead of stream data');
          return;
        }

        const cleanSegment = stripSpoofedImageHeaderFromTs(rawBuf);
        res.setHeader('Content-Type', resolveMediaSegmentContentType(cleanSegment, contentType));
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cache-Control', 'public, max-age=300');
        if (cleanSegment.length === rawBuf.length) {
          const contentRange = upstream.headers.get('content-range');
          if (contentRange) res.setHeader('Content-Range', contentRange);
          const acceptRanges = upstream.headers.get('accept-ranges');
          if (acceptRanges) res.setHeader('Accept-Ranges', acceptRanges);
        }
        res.status(upstream.status).send(cleanSegment);
        return;
      }

      if (!upstream.body) {
        res.status(upstream.status).end();
        return;
      }

      const reader = upstream.body.getReader();
      let headersWritten = false;
      let aborted = false;
      req.on('close', () => {
        aborted = true;
        reader.cancel().catch(() => {});
      });

      try {
        let initialBuf: Buffer = Buffer.alloc(0);
        while (!aborted) {
          const { done, value } = await reader.read();
          if (done) {
            if (!headersWritten) {
              headersWritten = true;
              const cleaned = stripSpoofedImageHeaderFromTs(initialBuf);
              res.status(upstream.status);
              res.setHeader('Content-Type', resolveMediaSegmentContentType(cleaned, contentType));
              res.setHeader('Access-Control-Allow-Origin', '*');
              res.setHeader('Cache-Control', 'public, max-age=300');
              if (cleaned.length > 0) res.write(cleaned);
            }
            break;
          }
          let buf: Buffer = Buffer.from(value);
          if (!headersWritten) {
            initialBuf = initialBuf.length > 0 ? Buffer.concat([initialBuf, buf]) : buf;
            if (initialBuf.length < 1024) {
              continue;
            }
            headersWritten = true;
            const cleaned = stripSpoofedImageHeaderFromTs(initialBuf);
            res.status(upstream.status);
            res.setHeader('Content-Type', resolveMediaSegmentContentType(cleaned, contentType));
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.setHeader('Cache-Control', 'public, max-age=300');
            const acceptRanges = upstream.headers.get('accept-ranges');
            if (acceptRanges) res.setHeader('Accept-Ranges', acceptRanges);
            if (cleaned.length === initialBuf.length) {
              const cLen = upstream.headers.get('content-length');
              const cRange = upstream.headers.get('content-range');
              if (cLen) res.setHeader('Content-Length', cLen);
              if (cRange) res.setHeader('Content-Range', cRange);
            }
            buf = cleaned;
          }
          if (!res.write(buf)) {
            await new Promise<void>((resolve) => res.once('drain', resolve));
          }
        }
        if (!res.writableEnded) res.end();
      } catch {
        if (!res.headersSent) res.status(502);
        if (!res.writableEnded) res.end();
      }
    } catch {
      if (!res.headersSent) res.status(502).send('Stream proxy timeout or error');
    }
  });

  // Same-origin MP4 Range proxy (for fast-start MP4 direct streams like MySeed CDN & backups)
  app.get('/api/stream/mp4', async (req, res) => {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url.trim() : '';
    const rawRef = typeof req.query.ref === 'string' ? req.query.ref.trim() : 'https://d.myseed.tv/';
    const omitReferer = rawRef === 'none';

    const parsedUrl = parseSafeExternalHttpUrl(rawUrl);
    if (!parsedUrl) {
      res.status(400).json({ error: 'Invalid MP4 stream URL' });
      return;
    }
    const hostGrant = typeof req.query.hg === 'string' ? req.query.hg.trim() : '';
    if (!isAllowedStreamUpstream(parsedUrl.hostname, hostGrant)) {
      res.status(403).json({
        error: `Upstream host "${parsedUrl.hostname}" is not allowed`,
        rejectedHost: parsedUrl.hostname,
      });
      return;
    }
    const parsedRef = omitReferer ? null : parseSafeExternalHttpUrl(rawRef);
    const omitUa =
      req.query.ua === 'none' || /\.hakunaymatata\.com$/i.test(parsedUrl.hostname);

    const headers: Record<string, string> = {
      Accept: '*/*',
    };
    if (!omitUa) {
      headers['User-Agent'] =
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36';
    }
    if (!omitReferer) {
      headers.Referer = parsedRef ? parsedRef.toString() : 'https://d.myseed.tv/';
    }
    if (typeof req.headers.range === 'string' && req.headers.range) {
      headers.Range = req.headers.range;
    }

    try {
      const { response: upstream } = await fetchUpstreamWithRetry(parsedUrl.toString(), headers, 20000);
      if (!upstream.ok && upstream.status !== 206) {
        res.status(upstream.status >= 400 && upstream.status < 600 ? upstream.status : 502).send('Upstream MP4 error');
        return;
      }

      const upstreamCt = (upstream.headers.get('content-type') || '').toLowerCase();
      const safeCt =
        upstreamCt.startsWith('video/') || upstreamCt.startsWith('audio/') ? upstreamCt : 'video/mp4';
      res.status(upstream.status);
      res.setHeader('Content-Type', safeCt);
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Accept-Ranges', upstream.headers.get('accept-ranges') || 'bytes');
      const cLen = upstream.headers.get('content-length');
      const cRange = upstream.headers.get('content-range');
      if (cLen) res.setHeader('Content-Length', cLen);
      if (cRange) res.setHeader('Content-Range', cRange);

      if (!upstream.body) {
        res.end();
        return;
      }
      const nodeStream = Readable.fromWeb(upstream.body as unknown as import('node:stream/web').ReadableStream);
      req.on('close', () => {
        nodeStream.destroy();
      });
      nodeStream.on('error', () => {
        if (!res.writableEnded) res.end();
      });
      nodeStream.pipe(res);
    } catch {
      if (!res.headersSent) res.status(502).send('MP4 proxy timeout or error');
    }
  });

  // Serve cached AI-translated Arabic WebVTT subtitles
  app.get('/api/subtitles/translated', (req, res) => {
    const id = typeof req.query.id === 'string' ? req.query.id.trim() : '';
    const vtt = id ? getCachedTranslatedVtt(id) : null;
    if (!vtt) {
      res.status(404).send('Subtitle translation expired or not found');
      return;
    }
    res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.send(vtt);
  });

  // On-demand contextual non-literal Arabic subtitle WebVTT (additive option in Subtitle Settings)
  app.get('/api/subtitles/natural', async (req, res) => {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url.trim() : '';
    const parsedUrl = parseSafeExternalHttpUrl(rawUrl);
    if (!parsedUrl) {
      res.status(400).json({ error: 'رابط ملف الترجمة غير صالح.' });
      return;
    }
    const mode = req.query.mode === 'polish_ar' ? 'polish_ar' : 'en_to_ar';
    const title = typeof req.query.title === 'string' ? req.query.title.trim().slice(0, 120) : '';
    const rawMediaType = typeof req.query.mediaType === 'string' ? req.query.mediaType.trim() : '';
    const mediaType = (['movie', 'series', 'anime', 'cartoon'].includes(rawMediaType)
      ? rawMediaType
      : 'series') as MediaType;
    const rawShift = Number(req.query.shift);
    const shiftSec = Number.isFinite(rawShift) ? Math.max(-120, Math.min(120, rawShift)) : 0;

    try {
      const result = await generateNaturalArabicVtt({
        rawUrl: parsedUrl.toString(),
        mode,
        title,
        mediaType,
        shiftSec,
      });
      if (!result.ok) {
        const errResult = result as { ok: false; status: number; error: string };
        res.status(errResult.status).json({ error: errResult.error });
        return;
      }
      res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.send(result.vtt);
    } catch (error) {
      console.error('Natural subtitle generation error:', error);
      res.status(502).json({ error: 'تعذر تجهيز الترجمة الطبيعية حالياً.' });
    }
  });

  // Convert remote .srt / .vtt / .zip / .gz subtitle file (UTF-8 or Windows-1256 Arabic) to clean WebVTT
  app.get('/api/subtitles/vtt', async (req, res) => {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url.trim() : '';
    const parsedUrl = parseSafeExternalHttpUrl(rawUrl);

    if (!parsedUrl) {
      res.status(400).send('Invalid subtitle source');
      return;
    }

    const isRezesubs = /rezesubs\.com|vidzee\.wtf/i.test(parsedUrl.hostname);
    const useBrowserUa =
      isRezesubs || /workers\.dev|hakunaymatata\.com/i.test(parsedUrl.hostname);
    try {
      const { response: upstream } = await fetchUpstreamWithRetry(
        parsedUrl.toString(),
        isRezesubs
          ? {
              'User-Agent':
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
              Referer: 'https://player.vidzee.wtf/',
              Origin: 'https://player.vidzee.wtf',
            }
          : useBrowserUa
          ? {
              'User-Agent':
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
            }
          : { 'User-Agent': 'TemporaryUserAgent' },
        9000
      );
      if (!upstream.ok) {
        res.status(502).send('Failed to fetch subtitle');
        return;
      }

      const maxDecompressedBytes = 6 * 1024 * 1024;
      let buf: Uint8Array = new Uint8Array(await readResponseBufferCapped(upstream, 4 * 1024 * 1024));
      if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
        const zipBuf = Buffer.from(buf);
        let offset = 0;
        let extracted: Uint8Array | null = null;
        while (offset + 30 < zipBuf.length) {
          if (zipBuf.readUInt32LE(offset) !== 0x04034b50) break;
          const comp = zipBuf.readUInt16LE(offset + 8);
          const compSize = zipBuf.readUInt32LE(offset + 18);
          const fnLen = zipBuf.readUInt16LE(offset + 26);
          const exLen = zipBuf.readUInt16LE(offset + 28);
          const dStart = offset + 30 + fnLen + exLen;
          const fn = zipBuf.subarray(offset + 30, offset + 30 + fnLen).toString('utf8');
          if (compSize > 4 * 1024 * 1024 || dStart + compSize > zipBuf.length) break;
          if (/\.(srt|vtt)$/i.test(fn)) {
            const slice = zipBuf.subarray(dStart, dStart + compSize);
            extracted =
              comp === 0
                ? new Uint8Array(slice)
                : comp === 8
                ? new Uint8Array(inflateRawSync(slice, { maxOutputLength: maxDecompressedBytes }))
                : null;
            if (extracted) break;
          }
          offset = dStart + compSize;
        }
        if (extracted) buf = extracted;
      } else if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
        buf = new Uint8Array(gunzipSync(buf, { maxOutputLength: maxDecompressedBytes }));
      }
      const text = decodeSubtitleBuffer(buf)
        .replace(/^\uFEFF/, '')
        .replace(/\r\n?/g, '\n');

      const rawShift = Number(req.query.shift);
      const shiftSec = Number.isFinite(rawShift) ? Math.max(-120, Math.min(120, rawShift)) : 0;

      const parseVttSec = (rawTs: string): number => {
        const clean = rawTs.trim().replace(',', '.');
        const parts = clean.split(':');
        if (parts.length === 3) {
          return (parseFloat(parts[0]) || 0) * 3600 + (parseFloat(parts[1]) || 0) * 60 + (parseFloat(parts[2]) || 0);
        }
        if (parts.length === 2) {
          return (parseFloat(parts[0]) || 0) * 60 + (parseFloat(parts[1]) || 0);
        }
        return parseFloat(clean) || 0;
      };

      const formatVttSec = (sec: number): string => {
        const clamped = Math.max(0, sec);
        const totalMs = Math.round(clamped * 1000);
        const hrs = Math.floor(totalMs / 3600000);
        const mins = Math.floor((totalMs % 3600000) / 60000);
        const secs = Math.floor((totalMs % 60000) / 1000);
        const ms = totalMs % 1000;
        return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
      };

      const isAlreadyVtt = /^\s*WEBVTT\b/i.test(text);
      if (isAlreadyVtt && Math.abs(shiftSec) < 0.05) {
        const cleanVtt = text
          .split(/\n{2,}/)
          .reduce<string[]>((acc, block, idx, arr) => {
            const lines = block.split('\n');
            const timingIdx = lines.findIndex((l) => l.includes('-->'));
            if (timingIdx === -1) {
              acc.push(block);
              return acc;
            }
            const rawPayload = lines.slice(timingIdx + 1).join('\n');
            if (!rawPayload.trim()) {
              return acc;
            }
            if (isSubtitlePromoOrAdBlock(rawPayload)) {
              const nextBlock = arr[idx + 1];
              if (nextBlock) {
                const nextLines = nextBlock.split('\n');
                const nextTimingIdx = nextLines.findIndex((l) => l.includes('-->'));
                if (
                  nextTimingIdx !== -1 &&
                  !nextLines.slice(nextTimingIdx + 1).join('\n').trim()
                ) {
                  arr[idx + 1] = '';
                }
              }
              return acc;
            }
            acc.push(block);
            return acc;
          }, [])
          .filter((b, i) => i === 0 || b.trim().length > 0)
          .join('\n\n');
        res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.send(cleanVtt);
        return;
      }

      const cleanBlocks: string[] = [];
      let droppedAdPrev = false;
      for (const block of text.split(/\n{2,}/)) {
        const lines = block.split('\n');
        const timingIdx = lines.findIndex((l) => l.includes('-->'));
        if (timingIdx === -1) {
          droppedAdPrev = false;
          continue;
        }

        const rawPayload = lines.slice(timingIdx + 1).join('\n');
        if (droppedAdPrev && !rawPayload.replace(/<[^>]+>/g, '').trim()) {
          droppedAdPrev = false;
          continue;
        }
        if (isSubtitlePromoOrAdBlock(rawPayload)) {
          droppedAdPrev = true;
          continue;
        }
        if (!cleanSubtitleCueText(rawPayload)) {
          droppedAdPrev = false;
          continue;
        }
        droppedAdPrev = false;

        const timingRaw = lines[timingIdx].replace(/(\d{1,2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
        const [startRaw, endRest] = timingRaw.split('-->');
        if (!startRaw || !endRest) continue;
        const endParts = endRest.trim().split(/\s+/);
        const endRaw = endParts[0];
        const extraSettings = endParts.slice(1).join(' ');

        if (Math.abs(shiftSec) >= 0.05) {
          const nextStart = parseVttSec(startRaw) + shiftSec;
          const nextEnd = parseVttSec(endRaw) + shiftSec;
          if (nextEnd <= 0.05) continue;
          const timingLine = `${formatVttSec(Math.max(0, nextStart))} --> ${formatVttSec(nextEnd)}${
            extraSettings ? ` ${extraSettings}` : ''
          }`;
          cleanBlocks.push(`${timingLine}\n${rawPayload.trimEnd()}`);
        } else {
          const timingLine = `${startRaw.trim()} --> ${endRaw}${
            extraSettings ? ` ${extraSettings}` : ''
          }`;
          cleanBlocks.push(`${timingLine}\n${rawPayload.trimEnd()}`);
        }
      }

      const vttOutput = `WEBVTT\n\n${cleanBlocks.join('\n\n')}`;
      res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.send(vttOutput);
    } catch {
      res.status(502).send('Subtitle proxy error');
    }
  });

  // Downloadable NYXO Companion Chrome Extension v2.0 (Arabic & Foreign Stream Sniffer)
  app.get('/api/extension/download', (req, res) => {
    const rawProto = (req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim().toLowerCase();
    const safeProto = rawProto === 'http' || rawProto === 'https' ? rawProto : req.protocol;
    const rawHost = ((req.headers['x-forwarded-host'] as string | undefined)?.split(',')[0]?.trim() || req.get('host') || 'localhost:3000').trim();
    const safeHost = /^[a-zA-Z0-9.-]+(?::\d{1,5})?$/.test(rawHost) ? rawHost : 'localhost:3000';
    const fallbackOrigin = `${safeProto}://${safeHost}`;
    const hostOrigin = (process.env.APP_URL && /^https?:\/\//i.test(process.env.APP_URL)
      ? process.env.APP_URL
      : fallbackOrigin
    ).replace(/\/$/, '');

    const manifest = JSON.stringify(
      {
        manifest_version: 3,
        name: 'NYXO Video Bridge',
        version: '2.0.0',
        description:
          'Detect direct HLS (.m3u8), MP4, and embedded streams from any Arabic or foreign web page and send them to NYXO.',
        permissions: ['activeTab', 'scripting'],
        action: {
          default_popup: 'popup.html',
          default_title: 'Send Stream to NYXO',
        },
      },
      null,
      2
    );

    const popupHtml = `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8" />
<style>
  body { width: 340px; margin: 0; padding: 14px; background: #000; color: #fff; font-family: system-ui, sans-serif; }
  h1 { font-size: 15px; margin: 0 0 6px; letter-spacing: 0.4px; }
  p { font-size: 12px; color: #a1a1aa; margin: 0 0 12px; line-height: 1.5; }
  button.primary { width: 100%; padding: 10px; border: 0; border-radius: 8px; background: #fff; color: #000; font-weight: 700; font-size: 12px; cursor: pointer; }
  button.primary:hover { background: #e4e4e7; }
  #status { margin-top: 10px; font-size: 11px; color: #d4d4d8; }
  #list { margin-top: 10px; display: flex; flex-direction: column; gap: 6px; max-height: 220px; overflow-y: auto; }
  .item { display: flex; flex-direction: column; gap: 4px; padding: 8px; border: 1px solid #27272a; border-radius: 8px; background: #09090b; }
  .tag { font-size: 10px; color: #a1a1aa; font-family: monospace; }
  .url { font-size: 11px; color: #fff; word-break: break-all; direction: ltr; text-align: left; }
  .send { padding: 6px 8px; border: 0; border-radius: 6px; background: #fff; color: #000; font-weight: 700; font-size: 11px; cursor: pointer; }
</style>
</head>
<body>
  <h1>NYXO Video Bridge v2</h1>
  <p>يلتقط روابط البث المباشر (M3U8 / MP4) أو المشغل من الصفحة الحالية لربطها بأي حلقة أو فيلم عربي أو أجنبي في NYXO.</p>
  <button id="captureBtn" class="primary">فحص الصفحة والتقاط الروابط</button>
  <div id="status"></div>
  <div id="list"></div>
  <script src="popup.js"></script>
</body>
</html>`;

    const popupJs = `const NYXO_ORIGIN = ${JSON.stringify(hostOrigin)};
const AD_RE = /doubleclick|googlesyndication|googleads|adsystem|popads|popcash|exoclick|trafficjunky|facebook\\.com\\/plugins|analytics|clarity\\.ms/i;

function openInNyxo(url, title) {
  const target = NYXO_ORIGIN + '/?importUrl=' + encodeURIComponent(url) + '&importTitle=' + encodeURIComponent(title || 'فيديو مستورد');
  chrome.tabs.create({ url: target });
}

document.getElementById('captureBtn').addEventListener('click', async () => {
  const statusEl = document.getElementById('status');
  const listEl = document.getElementById('list');
  listEl.innerHTML = '';
  statusEl.textContent = 'جاري فحص الفيديو وإطارات الصفحة...';

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) { statusEl.textContent = 'تعذر الوصول للتاب.'; return; }

  const results = await chrome.scripting.executeScript({
    target: { tabId: tab.id, allFrames: true },
    func: () => {
      const candidates = [];
      const add = (url, kind, priority) => {
        if (!url || typeof url !== 'string') return;
        if (!url.startsWith('http')) return;
        candidates.push({ url, kind, priority, title: document.title || '' });
      };

      // 1. Performance resource entries (catches HLS .m3u8 and MP4 streams even when <video> uses blob:)
      try {
        const entries = performance.getEntriesByType('resource') || [];
        for (const e of entries) {
          const u = e.name || '';
          if (/\\.m3u8(\\?|$)/i.test(u)) add(u, 'HLS Direct (.m3u8)', 1);
          else if (/\\.(mp4|mkv|webm|mov)(\\?|$)/i.test(u) && !/\\.(ts|m4s)(\\?|$)/i.test(u)) add(u, 'Direct Video (.mp4)', 2);
        }
      } catch {}

      // 2. HTML5 <video> and <source> tags
      const vids = Array.from(document.querySelectorAll('video'));
      for (const v of vids) {
        add(v.currentSrc || v.src, 'Video Element', 3);
        const sources = Array.from(v.querySelectorAll('source'));
        for (const s of sources) add(s.src, 'Video Source', 3);
      }

      // 3. Non-ad <iframe> embeds
      const iframes = Array.from(document.querySelectorAll('iframe'));
      for (const f of iframes) {
        if (f.src) add(f.src, 'Embed Frame', 5);
      }

      return candidates;
    }
  });

  const seen = new Set();
  const merged = [];
  for (const frameRes of results) {
    const arr = Array.isArray(frameRes.result) ? frameRes.result : [];
    for (const item of arr) {
      if (AD_RE.test(item.url) || seen.has(item.url)) continue;
      seen.add(item.url);
      merged.push({ ...item, title: item.title || tab.title || 'فيديو خارجي' });
    }
  }

  merged.sort((a, b) => a.priority - b.priority);

  if (merged.length === 0) {
    statusEl.textContent = 'لم يتم العثور على بث بعد. شغّل الفيديو في الصفحة لبضع ثوانٍ ثم أعد الفحص.';
    return;
  }

  if (merged.length === 1) {
    openInNyxo(merged[0].url, merged[0].title);
    return;
  }

  statusEl.textContent = 'تم اكتشاف ' + merged.length + ' مصدر — اختر الأنسب (يفضل M3U8 أو MP4):';
  for (const item of merged.slice(0, 8)) {
    const card = document.createElement('div');
    card.className = 'item';
    const tag = document.createElement('div');
    tag.className = 'tag';
    tag.textContent = item.kind;
    const urlDiv = document.createElement('div');
    urlDiv.className = 'url';
    urlDiv.textContent = item.url.slice(0, 110) + (item.url.length > 110 ? '...' : '');
    const btn = document.createElement('button');
    btn.className = 'send';
    btn.textContent = 'إرسال إلى NYXO';
    btn.addEventListener('click', () => openInNyxo(item.url, item.title));
    card.appendChild(tag);
    card.appendChild(urlDiv);
    card.appendChild(btn);
    listEl.appendChild(card);
  }
});`;

    const zipBuf = createZipBuffer([
      { name: 'nyxo-extension/manifest.json', content: manifest },
      { name: 'nyxo-extension/popup.html', content: popupHtml },
      { name: 'nyxo-extension/popup.js', content: popupJs },
    ]);

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="nyxo-extension.zip"');
    res.send(zipBuf);
  });

  app.use('/api', (err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    const anyErr = err as { type?: string; status?: number };
    if (anyErr?.type === 'entity.parse.failed' || anyErr?.status === 400) {
      res.status(400).json({ error: 'صيغة البيانات المرسلة غير صالحة.' });
      return;
    }
    if (anyErr?.type === 'entity.too.large' || anyErr?.status === 413) {
      res.status(413).json({ error: 'حجم الطلب يتجاوز الحد المسموح.' });
      return;
    }
    if (res.headersSent) {
      next(err);
      return;
    }
    res.status(500).json({ error: 'حدث خطأ غير متوقع في الخادم.' });
  });

  return app;
}
