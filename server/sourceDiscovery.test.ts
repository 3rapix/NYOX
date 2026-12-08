import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildMySeedSearchVariants,
  clearTitleSourcesCacheForTest,
  findWatchSourcesWithStatus,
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
});

