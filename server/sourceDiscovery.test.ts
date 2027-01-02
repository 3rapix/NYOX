import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildMySeedSearchVariants,
  clearTitleSourcesCacheForTest,
  evaluateMovieDuration,
  evaluateStreamLanguage,
  extractLarozaVideoCardsFromHtml,
  findSubtitlesForMedia,
  findWatchSourcesWithStatus,
  isMoviePayloadMismatched,
  isStrictArabicWorkMatch,
  mergeVerifiedDirectStreams,
  type FindWatchSourcesParams,
} from './mediaDiscovery';
import type { WebSourceLink } from '../src/types/media';

function makeVideoSource(url: string, qualityLabel: string, extra?: Partial<WebSourceLink> & { resolutionScore?: number; langScore?: number }): WebSourceLink & { resolutionScore?: number; langScore?: number } {
  return {
    title: `مصدر مباشر · ${qualityLabel}`,
    url,
    sourceType: 'video',
    subtitleLabel: 'مترجم للعربية',
    providerName: 'NYXO Direct HLS',
    isBackup: false,
    supportsSubtitles: true,
    ...extra,
  };
}

describe('mergeVerifiedDirectStreams (resolution-first ranking)', () => {
  it('ranks 1080p ahead of 480p as المصدر الأفضل even when 480p has higher langScore', () => {
    const ranked = mergeVerifiedDirectStreams([
      makeVideoSource('/api/stream/hls?url=https%3A%2F%2Fa.example%2F480.m3u8', '480p', {
        resolutionScore: 480,
        langScore: 15,
      }),
      makeVideoSource('/api/stream/hls?url=https%3A%2F%2Fb.example%2F1080.m3u8', '1080p', {
        resolutionScore: 1080,
        langScore: 0,
      }),
      makeVideoSource('/api/stream/hls?url=https%3A%2F%2Fc.example%2F720.m3u8', '720p', {
        resolutionScore: 720,
        langScore: 8,
      }),
    ]);

    expect(ranked).toHaveLength(3);
    expect(ranked[0].title).toBe('المصدر الأفضل · 1080p');
    expect(ranked[0].url).toContain('1080.m3u8');
    expect(ranked[1].title).toBe('مصدر بديل 1 · 720p');
    expect(ranked[2].title).toBe('مصدر بديل 2 · 480p');
  });

  it('ranks confirmed original audio ahead of undetermined and dubs even when the dub is higher resolution', () => {
    const ranked = mergeVerifiedDirectStreams([
      makeVideoSource('/api/stream/hls?url=https%3A%2F%2Fa.example%2Fd1080.m3u8', '1080p', {
        resolutionScore: 1080,
        langScore: -10,
      }),
      makeVideoSource('/api/stream/hls?url=https%3A%2F%2Fb.example%2Fund1080.m3u8', '1080p', {
        resolutionScore: 1080,
        langScore: 15,
      }),
      makeVideoSource('/api/stream/hls?url=https%3A%2F%2Fc.example%2Fja720.m3u8', '720p', {
        resolutionScore: 720,
        langScore: 30,
      }),
      makeVideoSource('/api/stream/hls?url=https%3A%2F%2Fd.example%2Fja4k.m3u8', '4K', {
        resolutionScore: 2160,
        langScore: 30,
      }),
    ]);

    expect(ranked[0].url).toContain('ja4k.m3u8');
    expect(ranked[0].title).toBe('المصدر الأفضل · 4K');
    expect(ranked[1].url).toContain('ja720.m3u8');
    expect(ranked[2].url).toContain('und1080.m3u8');
    expect(ranked[3].url).toContain('d1080.m3u8');
    expect(ranked[3].title).toContain('دبلجة إنجليزية');
  });

  it('keeps up to 12 distinct verified sources instead of capping at 6', () => {
    const many = Array.from({ length: 14 }, (_, i) =>
      makeVideoSource(`/api/stream/hls?url=https%3A%2F%2Fcdn.example%2Fs${i}.m3u8`, '1080p', {
        resolutionScore: 1080,
        langScore: 10,
      })
    );
    const ranked = mergeVerifiedDirectStreams(many);
    expect(ranked).toHaveLength(12);
  });

  it('ranks clean digital releases ahead of CAM recordings within the same language tier', () => {
    const ranked = mergeVerifiedDirectStreams([
      {
        ...makeVideoSource('/api/stream/hls?url=https%3A%2F%2Fcdn.example%2Fcam1080.m3u8', '1080p', {
          resolutionScore: 1080,
          langScore: 30,
        }),
        isCamRelease: true,
      },
      makeVideoSource('/api/stream/hls?url=https%3A%2F%2Fcdn.example%2Fclean720.m3u8', '720p', {
        resolutionScore: 720,
        langScore: 30,
      }),
    ]);

    expect(ranked[0].url).toContain('clean720.m3u8');
    expect(ranked[1].url).toContain('cam1080.m3u8');
    expect(ranked[1].title).toContain('تصوير سينما');
  });

  it('retains multi-audio, low-res, and other-language dubs while keeping original/clean on top', () => {
    const frDub = evaluateStreamLanguage(['fr'], 'en');
    expect(frDub.allowed).toBe(true);
    expect(frDub.langScore).toBe(-50);
    expect(frDub.dubLang).toBe('fr');

    const multiWithOrig = evaluateStreamLanguage(['fr', 'en'], 'en');
    expect(multiWithOrig.allowed).toBe(true);
    expect(multiWithOrig.langScore).toBe(18);

    const dualEnEs = evaluateStreamLanguage(['en', 'es'], 'ja');
    expect(dualEnEs.allowed).toBe(true);
    expect(dualEnEs.langScore).toBe(-10);

    const ranked = mergeVerifiedDirectStreams([
      {
        ...makeVideoSource('/api/stream/hls?url=https%3A%2F%2Fcdn.example%2Ffr1080.m3u8', '1080p', {
          resolutionScore: 1080,
          langScore: frDub.langScore,
        }),
        dubLang: frDub.dubLang,
      },
      makeVideoSource('/api/stream/hls?url=https%3A%2F%2Fcdn.example%2Fmulti720.m3u8', '720p', {
        resolutionScore: 720,
        langScore: multiWithOrig.langScore,
      }),
      makeVideoSource('/api/stream/hls?url=https%3A%2F%2Fcdn.example%2Forig480.m3u8', '480p', {
        resolutionScore: 480,
        langScore: 30,
      }),
      makeVideoSource('/api/stream/hls?url=https%3A%2F%2Fcdn.example%2Fendub1080.m3u8', '1080p', {
        resolutionScore: 1080,
        langScore: -10,
      }),
    ]);

    expect(ranked).toHaveLength(4);
    expect(ranked[0].url).toContain('orig480.m3u8');
    expect(ranked[1].url).toContain('multi720.m3u8');
    expect(ranked[2].url).toContain('endub1080.m3u8');
    expect(ranked[2].title).toContain('دبلجة إنجليزية');
    expect(ranked[3].url).toContain('fr1080.m3u8');
    expect(ranked[3].title).toContain('دبلجة فرنسية');
  });

  it('rejects mismatched movie titles, years, and durations while allowing valid cuts', () => {
    const pawnMeta = {
      titles: ['Pawn Sacrifice'],
      year: 2015,
      runtimeSeconds: 115 * 60,
    };

    expect(isMoviePayloadMismatched('Friday Night Lights', 2004, pawnMeta)).toBe(true);
    expect(isMoviePayloadMismatched('The Blind Side', undefined, pawnMeta)).toBe(true);
    expect(isMoviePayloadMismatched('Pawn Sacrifice (2014)', 2014, pawnMeta)).toBe(false);
    expect(isMoviePayloadMismatched('Server 1 · 720p HD', undefined, pawnMeta)).toBe(false);
    expect(isMoviePayloadMismatched('English Dub 1080p', undefined, pawnMeta)).toBe(false);

    expect(evaluateMovieDuration(520, pawnMeta.runtimeSeconds, true).allowed).toBe(false);
    expect(evaluateMovieDuration(4000, pawnMeta.runtimeSeconds, true).allowed).toBe(false);
    expect(evaluateMovieDuration(6900, pawnMeta.runtimeSeconds, true)).toEqual({
      allowed: true,
      mismatchWarning: false,
    });
    expect(evaluateMovieDuration(5800, pawnMeta.runtimeSeconds, true)).toEqual({
      allowed: true,
      mismatchWarning: true,
    });
  });
});

describe('findWatchSourcesWithStatus (caching, retry, upstream failure distinction)', () => {
  const baseParams: FindWatchSourcesParams = {
    title: 'مسلسل عربي تجريبي',
    mediaType: 'series',
    imdbId: '',
    externalId: 'arabic_test_1',
    seasonNumber: 1,
    episodeNumber: 1,
    subtitleLanguage: 'النسخة الأصلية (عربي)',
    isArabicOrigin: true,
  };

  beforeEach(() => {
    clearTitleSourcesCacheForTest();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('retries once after short backoff on a zero result and succeeds when retry finds sources', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce({ sources: [], upstreamFailed: false })
      .mockResolvedValueOnce({
        sources: [makeVideoSource('/api/stream/hls?url=https%3A%2F%2Fcdn.example%2Far.m3u8', '1080p')],
        upstreamFailed: false,
      });

    const result = await findWatchSourcesWithStatus(baseParams, {
      retryBackoffMs: 1,
      fetcher,
    });

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(result.sources).toHaveLength(1);
    expect(result.upstreamFailed).toBe(false);
  });

  it('falls back to cached last-good sources per title ID when fresh call returns fewer or zero sources', async () => {
    const sixSources = Array.from({ length: 6 }, (_, i) =>
      makeVideoSource(`/api/stream/hls?url=https%3A%2F%2Fcdn.example%2Fs${i}.m3u8`, i === 0 ? '1080p' : '720p')
    );

    const initial = await findWatchSourcesWithStatus(baseParams, {
      retryBackoffMs: 1,
      fetcher: async () => ({ sources: sixSources, upstreamFailed: false }),
    });
    expect(initial.sources).toHaveLength(6);

    // Subsequent call returns only 1 source -> must preserve all 6 last-good sources
    const degraded = await findWatchSourcesWithStatus(baseParams, {
      retryBackoffMs: 1,
      fetcher: async () => ({ sources: [sixSources[0]], upstreamFailed: false }),
    });
    expect(degraded.sources).toHaveLength(6);
    expect(degraded.fromCache).toBe(true);

    // Subsequent call fails completely (0 sources) -> still returns all 6 cached sources
    const transientMiss = await findWatchSourcesWithStatus(baseParams, {
      retryBackoffMs: 1,
      fetcher: async () => ({ sources: [], upstreamFailed: true }),
    });
    expect(transientMiss.sources).toHaveLength(6);
    expect(transientMiss.upstreamFailed).toBe(false);
  });

  it('distinguishes upstream call failure from genuine zero sources when no cache exists', async () => {
    const upstreamFailure = await findWatchSourcesWithStatus(baseParams, {
      retryBackoffMs: 1,
      fetcher: async () => ({ sources: [], upstreamFailed: true }),
    });
    expect(upstreamFailure.sources).toHaveLength(0);
    expect(upstreamFailure.upstreamFailed).toBe(true);

    clearTitleSourcesCacheForTest();

    const genuineZero = await findWatchSourcesWithStatus(baseParams, {
      retryBackoffMs: 1,
      fetcher: async () => ({ sources: [], upstreamFailed: false }),
    });
    expect(genuineZero.sources).toHaveLength(0);
    expect(genuineZero.upstreamFailed).toBe(false);
  });

  it('does not short-circuit Arabic titles when isArabicOrigin is false and no IMDb/TMDB ID exists', async () => {
    const calledUrls: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      calledUrls.push(url);
      if (url.includes('api.dailymotion.com/videos')) {
        return new Response(
          JSON.stringify({
            list: [{ id: 'x9testar', title: 'فيلم تيتو بطولة احمد السقا كامل', duration: 7100 }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('dailymotion.com/player/metadata/video/x9testar')) {
        return new Response(
          JSON.stringify({
            qualities: { auto: [{ url: 'https://proxy.dailymotion.example/stream.m3u8' }] },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('proxy.dailymotion.example/stream.m3u8')) {
        return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1280x720\nseg.m3u8\n', {
          status: 200,
        });
      }
      if (url.includes('archive.org/advancedsearch.php')) {
        return new Response(JSON.stringify({ response: { docs: [] } }), { status: 200 });
      }
      if (url.includes('m.myseed.tv') || url.includes('a.asd.homes') || url.includes('arabseed.show')) {
        return new Response('<html><title>MySeed</title></html>', { status: 200 });
      }
      return new Response('', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await findWatchSourcesWithStatus(
      {
        title: 'تيتو',
        mediaType: 'movie',
        imdbId: '',
        tmdbId: '',
        externalId: 'manual_movie_1',
        seasonNumber: 1,
        episodeNumber: 1,
        subtitleLanguage: 'مترجم للعربية',
        isArabicOrigin: false,
      },
      { retryBackoffMs: 1 }
    );

    expect(calledUrls.some((u) => u.includes('dailymotion.com') || u.includes('archive.org'))).toBe(true);
    expect(result.sources.length).toBeGreaterThan(0);
    expect(result.sources[0].url).toContain('/api/stream/hls');
  });
});

describe('Arabic search variants and strict matching', () => {
  it('includes colon-stripped base title in search variants', () => {
    const variants = buildMySeedSearchVariants('هيبتا: المحاضرة الاخيرة', 'movie', 1);
    expect(variants).toContain('هيبتا');
  });

  it('matches single-word Arabic titles with actor credits while rejecting promos/sequels', () => {
    expect(isStrictArabicWorkMatch('تيتو', 'فيلم تيتو بطولة احمد السقا كامل', 'movie', 1)).toBe(true);
    expect(isStrictArabicWorkMatch('تيتو', 'اعلان فيلم تيتو', 'movie', 1)).toBe(false);
    expect(isStrictArabicWorkMatch('الاختيار', 'مسلسل الاختيار 2 الحلقة 1', 'series', 1)).toBe(false);
  });

  it('includes Arabic orthographic variants like تاش ما تاش <-> طاش ما طاش and stripped seasons', () => {
    const tash = buildMySeedSearchVariants('تاش ما تاش', 'series', 1);
    expect(tash).toContain('طاش ما طاش');
    const shabab = buildMySeedSearchVariants('شباب البومب 13', 'series', 13);
    expect(shabab).toContain('شباب البومب');
    expect(shabab).toContain('شباب البومب 13');
  });

  it('extracts Laroza video cards from HTML including title attributes and inner text', () => {
    const html = `
      <div>
        <a href="./video.php?vid=abc123" title="مسلسل حرب الجبالي الحلقة 1 الاولي"></a>
        <a href="https://laroza1.asia/video.php?vid=def456"><span>مسلسل العتاولة 2 الحلقة 4</span></a>
      </div>
    `;
    const cards = extractLarozaVideoCardsFromHtml(html, 'https://laroza1.asia');
    expect(cards).toHaveLength(2);
    expect(cards[0]).toEqual({
      title: 'مسلسل حرب الجبالي الحلقة 1 الاولي',
      url: 'https://laroza1.asia/video.php?vid=abc123',
      vid: 'abc123',
    });
    expect(cards[1].title).toBe('مسلسل العتاولة 2 الحلقة 4');
    expect(cards[1].vid).toBe('def456');
  });
});

describe('Multi-country playback, HEVC fallback ranking, and diacritic Arabic captions', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    clearTitleSourcesCacheForTest();
  });

  it('deprioritizes HEVC-only streams behind universally playable H.264 while keeping HEVC when alone', () => {
    const withH264 = mergeVerifiedDirectStreams([
      {
        ...makeVideoSource('/api/stream/mp4?url=https%3A%2F%2Fbcdn.hakunaymatata.com%2Fhevc1080.mp4', '1080p'),
        resolutionScore: 1080,
        isHevcOnly: true,
      },
      {
        ...makeVideoSource('/api/stream/mp4?url=https%3A%2F%2Fbcdn.hakunaymatata.com%2Fh264720.mp4', '720p'),
        resolutionScore: 720,
        isHevcOnly: false,
      },
    ]);
    expect(withH264[0].url).toContain('h264720.mp4');
    expect(withH264[1].url).toContain('hevc1080.mp4');

    const hevcOnly = mergeVerifiedDirectStreams([
      {
        ...makeVideoSource('/api/stream/mp4?url=https%3A%2F%2Fbcdn.hakunaymatata.com%2Fonly720.mp4', '720p'),
        resolutionScore: 720,
        isHevcOnly: true,
      },
    ]);
    expect(hevcOnly).toHaveLength(1);
    expect(hevcOnly[0].url).toContain('only720.mp4');
  });

  it('routes IMDb/TMDB foreign shows with "ترجمة عربية" subtitleLabel to VidNest MP4 + captions (not Arabic MySeed)', async () => {
    clearTitleSourcesCacheForTest();
    const calledUrls: string[] = [];
    // Valid minimal MP4 header with ftyp + avc1 box so verifyDirectMp4Stream detects playable H.264 MP4
    const fakeMp4Head = Buffer.from(
      '\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2avc1mp41' + 'A'.repeat(4200),
      'latin1'
    );
    const fakeSrt =
      '1\n00:00:01,000 --> 00:00:04,000\nمرحبا بكم\n\n2\n00:00:05,000 --> 00:00:08,000\nالقواعد\n\n' +
      Array.from({ length: 15 }, (_, i) => `${i + 3}\n00:00:${10 + i},000 --> 00:00:${11 + i},000\nسطر ${i}\n`).join('\n');

    const testVidNestSecret = 'TestVidNestSecretKeyForUnitTesting1234567890';
    const encryptV2 = (payloadObj: unknown, nonce: string): { v: number; n: string; d: string } => {
      const key = createHash('sha256').update(`${nonce}|${testVidNestSecret}`).digest();
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const ct = Buffer.concat([cipher.update(JSON.stringify(payloadObj), 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return {
        v: 2,
        n: nonce,
        d: Buffer.concat([iv, ct, tag]).toString('base64url'),
      };
    };

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        calledUrls.push(url);
        if (url.includes('vidnest.fun/movie/')) {
          return new Response('<script src="/_next/static/chunks/abcdef123456.js"></script>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          });
        }
        if (url.includes('/_next/static/chunks/abcdef123456.js')) {
          return new Response(`"https://promox.vidnest.fun";"${testVidNestSecret}";`, {
            status: 200,
            headers: { 'content-type': 'application/javascript' },
          });
        }
        if (url.includes('api.themoviedb.org/3/tv/330613')) {
          return new Response(JSON.stringify({ id: 330613, original_language: 'th' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.includes('promox.vidnest.fun/vidlink/tv/330613/1/2')) {
          const n = new URL(url).searchParams.get('_n') || 'testnonce';
          return new Response(
            JSON.stringify(
              encryptV2(
                {
                  data: {
                    stream: {
                      qualities: {
                        '720': { url: 'https://bcdn.hakunaymatata.com/rules_ep2.mp4', type: 'mp4', codecName: 'h264' },
                      },
                      captions: [
                        {
                          language: 'اَلْعَرَبِيَّةُ',
                          type: 'srt',
                          url: 'https://cacdn.hakunaymatata.com/subtitle/rules_ep2_ar.srt',
                        },
                      ],
                    },
                  },
                },
                n
              )
            ),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (url.includes('bcdn.hakunaymatata.com/rules_ep2.mp4')) {
          return new Response(fakeMp4Head, {
            status: 206,
            headers: { 'content-type': 'video/mp4' },
          });
        }
        if (url.includes('cacdn.hakunaymatata.com/subtitle/rules_ep2_ar.srt')) {
          return new Response(fakeSrt, {
            status: 200,
            headers: { 'content-type': 'text/plain; charset=utf-8' },
          });
        }
        if (url.includes('promox.vidnest.fun/')) {
          return new Response(JSON.stringify({}), { status: 404 });
        }
        return new Response('', { status: 404 });
      })
    );

    const res = await findWatchSourcesWithStatus(
      {
        title: 'The Rules',
        mediaType: 'series',
        imdbId: 'tt50252733',
        tmdbId: '330613',
        seasonNumber: 1,
        episodeNumber: 2,
        subtitleLanguage: 'ترجمة عربية',
        isArabicOrigin: false,
      },
      { retryBackoffMs: 1 }
    );

    expect(calledUrls.some((u) => u.includes('myseed') || u.includes('arabseed'))).toBe(false);
    expect(res.sources.length).toBeGreaterThan(0);
    expect(res.sources[0].url).toContain('/api/stream/mp4');
    expect(res.sources[0].url).toContain('ua=none');

    const subs = await findSubtitlesForMedia({
      imdbId: 'tt50252733',
      tmdbId: '330613',
      title: 'The Rules',
      mediaType: 'series',
      seasonNumber: 1,
      episodeNumber: 2,
      preferredLang: 'ar',
    });
    expect(subs.length).toBeGreaterThan(0);
    expect(subs.some((s) => s.rawUrl.includes('rules_ep2_ar.srt'))).toBe(true);
  });
});

