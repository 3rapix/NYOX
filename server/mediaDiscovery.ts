import { spawnSync } from 'node:child_process';
import { createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { gunzipSync, inflateRawSync } from 'node:zlib';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { decryptVidZeeCiphertext } from './vidzeeDecoder.ts';
import {
  buildStreamProxyUrl,
  parseSafeExternalHttpUrl,
  registerAllowedStreamUrl,
} from './streamAllowlist.ts';
import type {
  DiscoveredMediaPayload,
  EpisodeItem,
  MediaType,
  RelatedMediaItem,
  SeasonData,
  SourceType,
  SubtitleTrackOption,
  WebSourceLink,
} from '../src/types/media.ts';
import {
  cleanSubtitleCueText,
  decodeSubtitleBuffer,
  isSubtitlePromoOrAdBlock,
} from '../src/lib/subtitleSanitizer.ts';

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

const GEMINI_PRIMARY_MODEL = 'gemini-4-hydrogen';
const GEMINI_LITE_MODEL = 'gemini-3.1-flash-lite';
const geminiModelCooldownUntil = new Map<string, number>();

function isGeminiRateLimitError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '');
  return (
    /429|RESOURCE_EXHAUSTED|quota|rate[- ]?limit/i.test(msg) ||
    (typeof err === 'object' &&
      err !== null &&
      ((err as any).status === 429 || (err as any).code === 429))
  );
}

function markGeminiModelCooldown(model: string, err: unknown) {
  const msg = err instanceof Error ? err.message : String(err || '');
  const retryMatch = msg.match(/"retryDelay"\s*:\s*"(\d+)s"/i);
  const parsedSec = retryMatch ? parseInt(retryMatch[1], 10) : 600;
  const cooldownMs = Math.min(60 * 60_000, Math.max(60_000, parsedSec * 1000));
  geminiModelCooldownUntil.set(model, Date.now() + cooldownMs);
}

function isGeminiModelAvailable(model: string): boolean {
  const until = geminiModelCooldownUntil.get(model) || 0;
  return Date.now() >= until;
}

async function callGeminiWithResilience<T>(
  ai: GoogleGenAI,
  requestFactory: (model: string, thinkingLevel: ThinkingLevel) => Promise<T>,
  options?: { preferLite?: boolean }
): Promise<{ ok: true; data: T } | { ok: false; rateLimited: boolean; lastError?: string }> {
  const ordered: Array<{ model: string; thinking: ThinkingLevel }> = options?.preferLite
    ? [
        { model: GEMINI_LITE_MODEL, thinking: ThinkingLevel.MINIMAL },
        { model: GEMINI_PRIMARY_MODEL, thinking: ThinkingLevel.LOW },
      ]
    : [
        { model: GEMINI_PRIMARY_MODEL, thinking: ThinkingLevel.LOW },
        { model: GEMINI_LITE_MODEL, thinking: ThinkingLevel.MINIMAL },
      ];

  let sawRateLimit = false;
  let lastError = '';
  for (const cand of ordered) {
    if (!isGeminiModelAvailable(cand.model)) {
      sawRateLimit = true;
      continue;
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const data = await requestFactory(cand.model, cand.thinking);
        return { ok: true, data };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err || '');
        lastError = msg.slice(0, 180);
        if (isGeminiRateLimitError(err)) {
          sawRateLimit = true;
          markGeminiModelCooldown(cand.model, err);
          break; // move immediately to next candidate model
        }
        const isTransient = /500|502|503|504|timeout|timed out|network|fetch|econnreset|unavailable/i.test(
          msg
        );
        if (isTransient && attempt === 0) {
          await new Promise((r) => setTimeout(r, 450));
          continue;
        }
        console.warn(`Gemini [${cand.model}] fallback error:`, lastError);
        break; // try next candidate model instead of aborting early
      }
    }
  }
  return { ok: false, rateLimited: sawRateLimit, lastError };
}

interface ParsedQueryIntent {
  cleanTitle: string;
  arabicTitle: string;
  searchVariants: string[];
  isArabicOrigin: boolean;
  originalLanguage: string;
  mediaType: MediaType;
  typeExplicit: boolean;
  requestedSeason: number | null;
  yearEstimate: number | null;
  seasonCountEstimate: number | null;
  episodeCountEstimate: number | null;
  wantsArabicSubtitles: boolean;
  synopsisArabic: string;
  genresArabic: string[];
  directUrl: string | null;
  resolvedImdbId?: string;
  resolvedAnilistId?: number;
}

function hasArabicScript(text: string): boolean {
  return /[\u0600-\u06FF]/.test(text);
}

function isDirectVideoFileUrl(url: string): boolean {
  return (
    /\.(mp4|webm|ogg|m3u8|mkv|mov)(\?.*)?$/i.test(url) ||
    /[?&](mime|type)=video/i.test(url) ||
    /\/playlist\.m3u8/i.test(url)
  );
}

function isSocialOrCatalogUrl(url: string): boolean {
  return /(?:tiktok\.com|instagram\.com|facebook\.com|fb\.watch|x\.com|twitter\.com|threads\.net|reddit\.com|imdb\.com|themoviedb\.org|anilist\.co|myanimelist\.net|shahid\.mbc\.net|watchit\.com|elcinema\.com|dailymotion\.com)/i.test(
    url
  );
}

function detectDirectUrl(input: string): { url: string; sourceType: SourceType } | null {
  const trimmed = input.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;

  if (isDirectVideoFileUrl(trimmed)) {
    return { url: trimmed, sourceType: 'video' };
  }
  return { url: trimmed, sourceType: 'embed' };
}

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, ' ')
    .trim();
}

function extractMetaTagsFromHtml(html: string): {
  title: string;
  description: string;
} {
  const grab = (re: RegExp) => {
    const m = html.match(re);
    return m?.[1] ? decodeHtmlEntities(m[1]) : '';
  };
  const ogTitle =
    grab(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) ||
    grab(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i) ||
    grab(/<meta[^>]+name=["']twitter:title["'][^>]+content=["']([^"']+)["']/i);
  const titleTag = grab(/<title[^>]*>([^<]+)<\/title>/i);
  const ogDesc =
    grab(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i) ||
    grab(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:description["']/i) ||
    grab(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i);

  return {
    title: ogTitle || titleTag,
    description: ogDesc,
  };
}

interface SocialUrlMetadataResult {
  identifiedTitle?: string;
  arabicTitle?: string;
  mediaType?: MediaType;
  isArabicOrigin?: boolean;
  yearEstimate?: number | null;
  imdbId?: string;
  anilistId?: number;
  snippetText: string;
}

function isSafeExternalTargetUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.split('#')[0].trim());
    if (!['http:', 'https:'].includes(parsed.protocol)) return false;
    if (parsed.username || parsed.password) return false;
    const h = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (!h || /^\d+$/.test(h) || /^0x[0-9a-f]+$/i.test(h)) return false;
    if (
      h === 'localhost' ||
      h === '::' ||
      h === '::1' ||
      h.startsWith('::ffff:') ||
      h.startsWith('fc') ||
      h.startsWith('fd') ||
      h.startsWith('fe80') ||
      h.startsWith('127.') ||
      h.startsWith('10.') ||
      h.startsWith('192.168.') ||
      h.startsWith('169.254.') ||
      h.startsWith('0.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
      /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h) ||
      h.endsWith('.internal') ||
      h.endsWith('.local') ||
      h.endsWith('.localhost')
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (map.size >= maxEntries && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

async function resolveSocialOrCatalogLink(
  rawUrl: string,
  details?: string,
  preferredType?: MediaType
): Promise<SocialUrlMetadataResult | null> {
  const trimmed = rawUrl.trim();
  if (!isSafeExternalTargetUrl(trimmed)) {
    return null;
  }
  const imdbMatch = trimmed.match(/imdb\.com\/title\/(tt\d{5,})/i);
  if (imdbMatch) {
    return {
      imdbId: imdbMatch[1],
      mediaType: preferredType,
      snippetText: trimmed,
    };
  }

  const anilistMatch = trimmed.match(/anilist\.co\/anime\/(\d+)/i);
  if (anilistMatch) {
    return {
      anilistId: parseInt(anilistMatch[1], 10),
      mediaType: 'anime',
      snippetText: trimmed,
    };
  }

  let oembedTitle = '';
  let oembedAuthor = '';
  if (/tiktok\.com/i.test(trimmed)) {
    const ttOembed = await fetchJsonSafe(
      `https://www.tiktok.com/oembed?url=${encodeURIComponent(trimmed)}`,
      3500
    );
    if (ttOembed?.title) {
      oembedTitle = String(ttOembed.title);
      oembedAuthor = String(ttOembed.author_name || '');
    }
  }

  let pageTitle = '';
  let pageDesc = '';
  try {
    let cur = trimmed;
    let res: Response | null = null;
    for (let hop = 0; hop <= 3; hop++) {
      if (!isSafeExternalTargetUrl(cur)) break;
      const attempt = await fetch(cur, {
        redirect: 'manual',
        signal: AbortSignal.timeout(4500),
        headers: {
          'User-Agent':
            'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
          'Accept-Language': 'ar,en;q=0.9',
        },
      });
      if (attempt.status >= 300 && attempt.status < 400) {
        const loc = attempt.headers.get('location');
        await attempt.body?.cancel().catch(() => {});
        if (!loc || hop === 3) break;
        const nextUrl = new URL(loc, cur).toString();
        if (!isSafeExternalTargetUrl(nextUrl)) break;
        cur = nextUrl;
        continue;
      }
      res = attempt;
      break;
    }
    if (res && res.ok) {
      const html = await res.text();
      const meta = extractMetaTagsFromHtml(html.slice(0, 120_000));
      pageTitle = meta.title;
      pageDesc = meta.description;
    }
  } catch {
    // ignore fetch error on blocked social pages
  }

  const slugHint = (() => {
    try {
      const u = new URL(trimmed);
      return decodeURIComponent(u.pathname)
        .replace(/[-_/]+/g, ' ')
        .replace(/\b(?:watch|reel|reels|shorts|status|video|posts|tv|movie)\b/gi, ' ')
        .replace(/\d{6,}/g, ' ')
        .trim();
    } catch {
      return '';
    }
  })();

  const combinedSnippet = [oembedTitle, oembedAuthor, pageTitle, pageDesc, slugHint, details || '']
    .filter(Boolean)
    .join(' | ')
    .slice(0, 900);

  const ai = getGeminiClient();
  if (ai && combinedSnippet) {
    const res = await callGeminiWithResilience(ai, (model, thinking) =>
      ai.models.generateContent({
        model,
        contents: `A user pasted a social media or movie/series webpage link hoping to find and add the underlying movie, TV series, anime, or cartoon.
URL: ${trimmed}
Page/oEmbed Metadata: ${combinedSnippet}
User extra details: ${details || 'None'}
User preferred type: ${preferredType || 'auto'}

Identify the EXACT movie, TV series, anime, or cartoon being shown, discussed, or tagged in this post/clip (convert hashtags like #جعفر_العمدة or clip titles like "Ichigo vs Ulquiorra" into the actual parent work title "جعفر العمدة" / "Bleach").
If the metadata clearly does NOT reference any identifiable movie/series/anime/cartoon, set found: false.`,
        config: {
          thinkingConfig: { thinkingLevel: thinking },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              found: { type: Type.BOOLEAN },
              identifiedTitle: { type: Type.STRING },
              arabicTitle: { type: Type.STRING },
              mediaType: { type: Type.STRING, enum: ['movie', 'series', 'anime', 'cartoon'] },
              isArabicOrigin: { type: Type.BOOLEAN },
              yearEstimate: { type: Type.INTEGER, nullable: true },
            },
            required: ['found', 'identifiedTitle'],
          },
        },
      })
    );
    if (res.ok) {
      try {
        const parsed = JSON.parse((res.data.text ?? '{}').trim());
        if (parsed.found && parsed.identifiedTitle) {
          return {
            identifiedTitle: String(parsed.identifiedTitle).trim(),
            arabicTitle: String(parsed.arabicTitle || parsed.identifiedTitle).trim(),
            mediaType: (['movie', 'series', 'anime', 'cartoon'].includes(parsed.mediaType)
              ? parsed.mediaType
              : preferredType || 'series') as MediaType,
            isArabicOrigin: Boolean(parsed.isArabicOrigin),
            yearEstimate:
              typeof parsed.yearEstimate === 'number' && parsed.yearEstimate > 1920
                ? parsed.yearEstimate
                : null,
            snippetText: combinedSnippet,
          };
        }
      } catch {
        // fall through to heuristic extraction
      }
    }
  }

  // Heuristic cleanup of oEmbed / og:title when Gemini is unavailable
  const rawCandidate = (oembedTitle || pageTitle || slugHint)
    .replace(/\s*[-|–—]\s*(?:TikTok|Instagram|X|Twitter|IMDb|TMDB|AniList|Dailymotion|elCinema).*$/i, '')
    .replace(/#\S+/g, (tag) => tag.replace(/#/g, '').replace(/_/g, ' '))
    .replace(/\s*\(\d{4}\).*$/, '')
    .trim();

  if (rawCandidate && rawCandidate.length >= 2 && !/^(login|sign in|instagram|tiktok|facebook|x)$/i.test(rawCandidate)) {
    return {
      identifiedTitle: rawCandidate,
      arabicTitle: rawCandidate,
      mediaType: preferredType,
      isArabicOrigin: hasArabicScript(rawCandidate),
      snippetText: combinedSnippet,
    };
  }

  return null;
}

function fallbackParseIntent(
  rawQuery: string,
  details?: string,
  preferredType?: MediaType
): ParsedQueryIntent {
  const combined = `${rawQuery} ${details || ''}`.trim();
  const seasonMatch = combined.match(/(?:season|s|موسم|الموسم)\s*(\d+)/i);
  const clean = rawQuery
    .replace(/(?:انمي|مسلسل|فيلم|كرتون|مترجم|مدبلج|season\s*\d+|s\d+|الموسم\s*\d+)/gi, '')
    .trim();
  const arabic = hasArabicScript(combined);
  const explicitAnime = /انمي|أنمي|anime/i.test(combined) || preferredType === 'anime';
  const explicitCartoon = /كرتون|cartoon/i.test(combined) || preferredType === 'cartoon';
  const explicitSeries =
    /مسلسل|series|season|موسم|حلقات|episodes/i.test(combined) || preferredType === 'series';
  const explicitMovie =
    preferredType === 'movie' || /(?:^|\s)(?:فيلم|فلم|movie|film|live\s*action)(?:\s|$)/i.test(combined);
  const yearMatch = combined.match(/\b(19\d{2}|20\d{2})\b/);

  const cleanTitle = clean || rawQuery.trim();
  const initialVariants: string[] = [];
  if (/تاش\s*ما\s*تاش/.test(cleanTitle)) {
    initialVariants.push(cleanTitle.replace(/تاش\s*ما\s*تاش/g, 'طاش ما طاش'));
  }

  return {
    cleanTitle,
    arabicTitle: cleanTitle,
    searchVariants: initialVariants,
    isArabicOrigin: arabic,
    originalLanguage: arabic ? 'ar' : explicitAnime ? 'ja' : '',
    mediaType: preferredType
      ? preferredType
      : explicitAnime
      ? 'anime'
      : explicitCartoon
      ? 'cartoon'
      : explicitSeries
      ? 'series'
      : 'movie',
    typeExplicit: Boolean(preferredType || explicitAnime || explicitCartoon || explicitSeries || explicitMovie),
    requestedSeason: seasonMatch ? parseInt(seasonMatch[1], 10) : null,
    yearEstimate: yearMatch ? parseInt(yearMatch[1], 10) : null,
    seasonCountEstimate: null,
    episodeCountEstimate: null,
    wantsArabicSubtitles: !arabic,
    synopsisArabic: '',
    genresArabic: [],
    directUrl: null,
  };
}

const parsedIntentCache = new Map<string, { value: ParsedQueryIntent; expiresAt: number }>();

function shouldUseGeminiUpfrontForQuery(rawQuery: string, details?: string): boolean {
  if (details && details.trim().length >= 3) return true;
  const trimmed = rawQuery.trim();
  if (/^tt\d{5,}$/i.test(trimmed)) return false;
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length >= 6) return true;
  if (/(?:فيلم عن|مسلسل عن|انمي عن|أنمي عن|بتاع|بطولة|اسمه ايه|اللي فيه|movie about|series about|show where)/i.test(trimmed)) {
    return true;
  }
  return false;
}

async function parseUserQueryIntent(
  rawQuery: string,
  details?: string,
  preferredType?: MediaType,
  forceGemini = false
): Promise<ParsedQueryIntent> {
  const trimmed = rawQuery.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    if (isDirectVideoFileUrl(trimmed)) {
      return {
        cleanTitle: details?.trim() || 'رابط مشاهدة مباشر',
        arabicTitle: details?.trim() || 'رابط مشاهدة مباشر',
        searchVariants: [],
        isArabicOrigin: false,
        originalLanguage: '',
        mediaType: preferredType || 'movie',
        typeExplicit: true,
        requestedSeason: null,
        yearEstimate: new Date().getFullYear(),
        seasonCountEstimate: 1,
        episodeCountEstimate: 1,
        wantsArabicSubtitles: true,
        synopsisArabic: '',
        genresArabic: [],
        directUrl: trimmed,
      };
    }

    if (isSocialOrCatalogUrl(trimmed)) {
      const socialResolved = await resolveSocialOrCatalogLink(trimmed, details, preferredType);
      if (socialResolved?.imdbId) {
        const fb = fallbackParseIntent(socialResolved.imdbId, details, preferredType);
        return {
          ...fb,
          cleanTitle: socialResolved.imdbId,
          resolvedImdbId: socialResolved.imdbId,
          typeExplicit: Boolean(preferredType),
        };
      }
      if (socialResolved?.anilistId) {
        const fb = fallbackParseIntent(details || 'Anime', details, 'anime');
        return {
          ...fb,
          mediaType: 'anime',
          resolvedAnilistId: socialResolved.anilistId,
          typeExplicit: true,
        };
      }
      if (socialResolved?.identifiedTitle) {
        rawQuery = socialResolved.identifiedTitle;
      } else {
        const urlMatch = detectDirectUrl(trimmed);
        return {
          cleanTitle: 'رابط مشاهدة مباشر',
          arabicTitle: 'رابط مشاهدة مباشر',
          searchVariants: [],
          isArabicOrigin: false,
          originalLanguage: '',
          mediaType: preferredType || 'movie',
          typeExplicit: true,
          requestedSeason: null,
          yearEstimate: new Date().getFullYear(),
          seasonCountEstimate: 1,
          episodeCountEstimate: 1,
          wantsArabicSubtitles: true,
          synopsisArabic: '',
          genresArabic: [],
          directUrl: urlMatch?.url || trimmed,
        };
      }
    } else {
      const urlMatch = detectDirectUrl(trimmed)!;
      return {
        cleanTitle: details?.trim() || 'رابط مشاهدة مباشر',
        arabicTitle: details?.trim() || 'رابط مشاهدة مباشر',
        searchVariants: [],
        isArabicOrigin: false,
        originalLanguage: '',
        mediaType: preferredType || 'movie',
        typeExplicit: true,
        requestedSeason: null,
        yearEstimate: new Date().getFullYear(),
        seasonCountEstimate: 1,
        episodeCountEstimate: 1,
        wantsArabicSubtitles: true,
        synopsisArabic: '',
        genresArabic: [],
        directUrl: urlMatch.url,
      };
    }
  }

  const fbType = fallbackParseIntent(rawQuery, details, preferredType);
  const cacheKey = `${rawQuery.trim().toLowerCase()}::${(details || '').trim().toLowerCase()}::${preferredType || 'auto'}`;
  const cachedIntent = parsedIntentCache.get(cacheKey);
  if (cachedIntent && cachedIntent.expiresAt > Date.now()) {
    return cachedIntent.value;
  }

  const ai = getGeminiClient();
  if (!ai || (!forceGemini && !shouldUseGeminiUpfrontForQuery(rawQuery, details))) {
    return fbType;
  }

  const geminiRes = await callGeminiWithResilience(ai, (model, thinking) =>
    ai.models.generateContent({
      model,
      contents: `Analyze and spell-correct this media search query (Arabic, Egyptian Arabic, or English): "${rawQuery}".
Additional user context / details (country, year, plot, actors, etc.): "${details || 'None'}".
Explicit type filter selected by user: "${preferredType || 'auto'}".
Important rules:
- If the user searches an iconic anime title without specifying "movie" (such as "Bleach", "One Piece", "Naruto", "Hunter x Hunter", "Death Note", "Jujutsu Kaisen"), prefer mediaType: "anime" (original anime series) NOT the live-action adaptation unless user explicitly asked for live action / movie!
- Use the extra details (country like مصر/أمريكا/كوريا/اليابان, release year, actor, plot hint) to disambiguate identically named works accurately.

Examples:
- "جعفر العمدة" -> isArabicOrigin: true, arabicTitle: "جعفر العمدة", cleanTitle: "Gaafar El Omda", searchVariants: ["Jaafar Al Omda", "Jaafer Al Omda"], mediaType: "series", episodeCountEstimate: 30, seasonCountEstimate: 1, yearEstimate: 2023
- "bleach" -> isArabicOrigin: false, arabicTitle: "بليتش", cleanTitle: "Bleach", mediaType: "anime", originalLanguage: "ja", yearEstimate: 2004
- "fast and furise" -> isArabicOrigin: false, arabicTitle: "السرعة والغضب", cleanTitle: "The Fast and the Furious", mediaType: "movie"
- "dexter" -> isArabicOrigin: false, arabicTitle: "ديكستر", cleanTitle: "Dexter", mediaType: "series"

Return accurate JSON:
1. cleanTitle: official English/international title (or transliterated title for Arabic works)
2. arabicTitle: accurate Arabic title
3. searchVariants: up to 3 alternative spellings (English/Romanized/Arabic) to help find it on IMDb/Wikipedia
4. isArabicOrigin: true if originally an Arabic/Egyptian/Gulf/Levantine production, false if foreign
5. mediaType: "movie", "series", "anime", or "cartoon"
6. requestedSeason: integer if a specific season was requested, else null
7. yearEstimate: release year integer if known, else null
8. seasonCountEstimate: total seasons integer if known, else null
9. episodeCountEstimate: total episodes if known, else null
10. wantsArabicSubtitles: boolean
11. synopsisArabic: concise 2-sentence plot summary in Arabic
12. genresArabic: up to 4 genre names in Arabic
13. originalLanguage: ISO 639-1 2-letter code (e.g. "en", "ja", "ar", "ko", "es", "fr", "hi", "tr")`,
      config: {
        thinkingConfig: { thinkingLevel: thinking },
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            cleanTitle: { type: Type.STRING },
            arabicTitle: { type: Type.STRING },
            searchVariants: { type: Type.ARRAY, items: { type: Type.STRING } },
            isArabicOrigin: { type: Type.BOOLEAN },
            originalLanguage: { type: Type.STRING },
            mediaType: { type: Type.STRING, enum: ['movie', 'series', 'anime', 'cartoon'] },
            requestedSeason: { type: Type.INTEGER, nullable: true },
            yearEstimate: { type: Type.INTEGER, nullable: true },
            seasonCountEstimate: { type: Type.INTEGER, nullable: true },
            episodeCountEstimate: { type: Type.INTEGER, nullable: true },
            wantsArabicSubtitles: { type: Type.BOOLEAN },
            synopsisArabic: { type: Type.STRING },
            genresArabic: { type: Type.ARRAY, items: { type: Type.STRING } },
          },
          required: [
            'cleanTitle',
            'arabicTitle',
            'isArabicOrigin',
            'mediaType',
            'wantsArabicSubtitles',
            'synopsisArabic',
            'genresArabic',
          ],
        },
      },
    })
  );

  if (!geminiRes.ok) {
    return fbType;
  }

  try {
    const parsed = JSON.parse((geminiRes.data.text ?? '{}').trim());
    const finalType = (preferredType ||
      (['movie', 'series', 'anime', 'cartoon'].includes(parsed.mediaType)
        ? parsed.mediaType
        : fbType.mediaType)) as MediaType;
    const resolved: ParsedQueryIntent = {
      cleanTitle: parsed.cleanTitle || rawQuery.trim(),
      arabicTitle: parsed.arabicTitle || parsed.cleanTitle || rawQuery.trim(),
      searchVariants: Array.isArray(parsed.searchVariants)
        ? parsed.searchVariants.filter((s: unknown) => typeof s === 'string' && s.trim()).slice(0, 4)
        : [],
      isArabicOrigin: Boolean(parsed.isArabicOrigin),
      originalLanguage:
        typeof parsed.originalLanguage === 'string' && parsed.originalLanguage.trim()
          ? parsed.originalLanguage.trim().toLowerCase().slice(0, 5)
          : parsed.isArabicOrigin
          ? 'ar'
          : finalType === 'anime'
          ? 'ja'
          : '',
      mediaType: finalType,
      typeExplicit: Boolean(preferredType || fbType.typeExplicit),
      requestedSeason:
        typeof parsed.requestedSeason === 'number' && parsed.requestedSeason > 0
          ? parsed.requestedSeason
          : null,
      yearEstimate:
        typeof parsed.yearEstimate === 'number' && parsed.yearEstimate > 1900
          ? parsed.yearEstimate
          : fbType.yearEstimate,
      seasonCountEstimate:
        typeof parsed.seasonCountEstimate === 'number' && parsed.seasonCountEstimate > 0
          ? parsed.seasonCountEstimate
          : null,
      episodeCountEstimate:
        typeof parsed.episodeCountEstimate === 'number' && parsed.episodeCountEstimate > 0
          ? parsed.episodeCountEstimate
          : null,
      wantsArabicSubtitles: parsed.wantsArabicSubtitles !== false,
      synopsisArabic: parsed.synopsisArabic || '',
      genresArabic: Array.isArray(parsed.genresArabic) ? parsed.genresArabic.slice(0, 5) : [],
      directUrl: null,
    };
    if (parsedIntentCache.size > 150) {
      const oldest = parsedIntentCache.keys().next().value;
      if (oldest) parsedIntentCache.delete(oldest);
    }
    parsedIntentCache.set(cacheKey, { value: resolved, expiresAt: Date.now() + 60 * 60_000 });
    return resolved;
  } catch {
    return fbType;
  }
}

interface ArabicSearchGroundingInfo {
  arabicTitle?: string;
  englishTitle?: string;
  mediaType?: MediaType;
  year?: number;
  seasonsCount?: number;
  episodesCount?: number;
  imdbId?: string;
  synopsisArabic?: string;
  genresArabic?: string[];
}

export class MediaNotFoundError extends Error {
  statusCode = 404;
  constructor(message = 'نعتذر، لم يتم العثور على الفيلم أو المسلسل الذي تبحث عنه.') {
    super(message);
    this.name = 'MediaNotFoundError';
  }
}

function normalizeMatchKey(val: string): string {
  return val
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '')
    .trim();
}

function isExcludedCandidate(
  excludeSet: Set<string>,
  ...candidates: Array<string | number | null | undefined>
): boolean {
  if (excludeSet.size === 0) return false;
  for (const c of candidates) {
    if (c === null || c === undefined) continue;
    const raw = String(c).trim().toLowerCase();
    if (!raw) continue;
    if (excludeSet.has(raw)) return true;
    const norm = normalizeMatchKey(raw);
    if (norm && excludeSet.has(norm)) return true;
  }
  return false;
}

async function searchArabicWorkWithGemini(
  rawQuery: string,
  intent: ParsedQueryIntent
): Promise<ArabicSearchGroundingInfo | null> {
  const ai = getGeminiClient();
  if (!ai) return null;
  const geminiRes = await callGeminiWithResilience(ai, (model) =>
    ai.models.generateContent({
      model,
      contents: `ابحث عن معلومات العمل الفني (فيلم أو مسلسل أو كرتون عربي/مصري): "${rawQuery}" (${intent.arabicTitle || intent.cleanTitle}).
أعد الإجابة بصيغة JSON فقط بدون أي نص إضافي بالبنية التالية:
{
  "arabicTitle": "الاسم العربي الرسمي",
  "englishTitle": "English or Romanized title",
  "mediaType": "movie" أو "series" أو "cartoon",
  "year": سنة العرض كرقم صحيح,
  "seasonsCount": عدد المواسم كرقم صحيح (1 للفيلم أو الموسم الواحد),
  "episodesCount": إجمالي عدد الحلقات كرقم صحيح (مثلاً 30 للمسلسلات الرمضانية، 1 للفيلم),
  "imdbId": "tt..." إن وجد أو "",
  "synopsisArabic": "ملخص القصة في جملتين بالعربية",
  "genresArabic": ["دراما", "تشويق"]
}`,
      config: {
        tools: [{ googleSearch: {} }],
      },
    })
  );
  if (!geminiRes.ok) return null;
  try {
    const text = (geminiRes.data.text ?? '').trim();
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return null;
    const data = JSON.parse(jsonMatch[0]);
    return {
      arabicTitle: typeof data.arabicTitle === 'string' ? data.arabicTitle : undefined,
      englishTitle: typeof data.englishTitle === 'string' ? data.englishTitle : undefined,
      mediaType: ['movie', 'series', 'anime', 'cartoon'].includes(data.mediaType)
        ? (data.mediaType as MediaType)
        : undefined,
      year: typeof data.year === 'number' && data.year > 1920 ? data.year : undefined,
      seasonsCount:
        typeof data.seasonsCount === 'number' && data.seasonsCount > 0 ? data.seasonsCount : undefined,
      episodesCount:
        typeof data.episodesCount === 'number' && data.episodesCount > 0
          ? data.episodesCount
          : undefined,
      imdbId:
        typeof data.imdbId === 'string' && /^tt\d{5,}$/.test(data.imdbId.trim())
          ? data.imdbId.trim()
          : undefined,
      synopsisArabic: typeof data.synopsisArabic === 'string' ? data.synopsisArabic : undefined,
      genresArabic: Array.isArray(data.genresArabic) ? data.genresArabic.slice(0, 4) : undefined,
    };
  } catch {
    return null;
  }
}

async function fetchJsonSafe(url: string, timeoutMs = 6000): Promise<any | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: {
          Accept: 'application/json',
          'User-Agent': 'NYXOApp/2.0 (https://nyxo.app; media@nyxo.app)',
        },
      });
      if (res.ok) {
        return await res.json();
      }
      if ((res.status === 429 || res.status >= 500) && attempt === 0) {
        await res.body?.cancel().catch(() => {});
        await new Promise((r) => setTimeout(r, 250));
        continue;
      }
      return null;
    } catch {
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 220));
        continue;
      }
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

// In-memory cache of Fribb anime-lists (maps IMDb/MAL <-> exact TMDB TV ID for anime)
interface AnimeListEntry {
  type?: string;
  mal_id?: number;
  anilist_id?: number;
  imdb_id?: string | string[];
  themoviedb_id?: number | { tv?: number | number[]; movie?: number | number[] };
  season?: { tmdb?: number; tvdb?: number };
  episode_offset?: { tmdb?: number; tvdb?: number };
}

let cachedAnimeList: AnimeListEntry[] | null = null;
let animeListLoadingPromise: Promise<AnimeListEntry[]> | null = null;

async function getAnimeMappings(): Promise<AnimeListEntry[]> {
  if (cachedAnimeList) return cachedAnimeList;
  if (animeListLoadingPromise) return animeListLoadingPromise;

  animeListLoadingPromise = (async () => {
    const data = await fetchJsonSafe(
      'https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-mini.json',
      5000
    );
    if (Array.isArray(data)) {
      cachedAnimeList = data;
      return data;
    }
    return [];
  })();

  const result = await animeListLoadingPromise;
  animeListLoadingPromise = null;
  return result;
}

function pickNumericId(val: number | number[] | undefined): string {
  if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  if (Array.isArray(val) && val.length > 0 && typeof val[0] === 'number') {
    return String(val[0]);
  }
  return '';
}

interface ResolvedIdsResult {
  tmdbId: string;
  imdbId: string;
  anilistId?: number;
  tmdbSeason?: number;
  tmdbEpisodeOffset?: number;
  tvdbSeason?: number;
}

function entryMatchesTmdbId(entry: AnimeListEntry, targetTmdb: number): boolean {
  if (typeof entry.themoviedb_id === 'number') return entry.themoviedb_id === targetTmdb;
  if (!entry.themoviedb_id) return false;
  const tv = entry.themoviedb_id.tv;
  const mv = entry.themoviedb_id.movie;
  const inVal = (v: number | number[] | undefined) =>
    typeof v === 'number' ? v === targetTmdb : Array.isArray(v) ? v.includes(targetTmdb) : false;
  return inVal(tv) || inVal(mv);
}

async function lookupAnimeTmdbFromFribb(params: {
  imdbId?: string;
  malId?: number;
  anilistId?: number;
  tmdbId?: string;
  tmdbSeason?: number;
}): Promise<ResolvedIdsResult> {
  const { imdbId, malId, anilistId, tmdbId, tmdbSeason } = params;
  const list = await getAnimeMappings();
  if (list.length === 0) return { tmdbId: tmdbId || '', imdbId: imdbId || '' };

  const numericTmdb = tmdbId && /^\d+$/.test(tmdbId) ? parseInt(tmdbId, 10) : 0;

  let match = list.find((entry) => {
    if (anilistId && entry.anilist_id === anilistId) return true;
    if (malId && entry.mal_id === malId) return true;
    if (imdbId) {
      if (Array.isArray(entry.imdb_id)) return entry.imdb_id.includes(imdbId);
      if (typeof entry.imdb_id === 'string') return entry.imdb_id === imdbId;
    }
    return false;
  });

  if (!match && numericTmdb > 0) {
    const tmdbMatches = list.filter((entry) => entryMatchesTmdbId(entry, numericTmdb) && entry.anilist_id);
    if (tmdbMatches.length > 0) {
      match =
        (tmdbSeason ? tmdbMatches.find((e) => e.season?.tmdb === tmdbSeason) : undefined) ||
        tmdbMatches.find((e) => e.season?.tmdb === 1) ||
        tmdbMatches[0];
    }
  }

  if (!match) return { tmdbId: tmdbId || '', imdbId: imdbId || '' };

  let tmdb = '';
  if (typeof match.themoviedb_id === 'number') {
    tmdb = String(match.themoviedb_id);
  } else if (match.themoviedb_id) {
    tmdb =
      pickNumericId(match.themoviedb_id.tv) ||
      pickNumericId(match.themoviedb_id.movie);
  }

  const resolvedImdb =
    imdbId ||
    (Array.isArray(match.imdb_id)
      ? match.imdb_id[0] || ''
      : typeof match.imdb_id === 'string'
      ? match.imdb_id
      : '');

  return {
    tmdbId: tmdb || tmdbId || '',
    imdbId: resolvedImdb,
    anilistId: match.anilist_id,
    tmdbSeason: match.season?.tmdb,
    tmdbEpisodeOffset: match.episode_offset?.tmdb ?? 0,
    tvdbSeason: match.season?.tvdb,
  };
}

async function lookupTmdbFromWikidata(imdbId: string): Promise<string> {
  if (!imdbId || !imdbId.startsWith('tt')) return '';
  const sparql = `SELECT ?tmdbTv ?tmdbMv WHERE {
    ?item wdt:P345 "${imdbId}".
    OPTIONAL { ?item wdt:P4985 ?tmdbTv. }
    OPTIONAL { ?item wdt:P4947 ?tmdbMv. }
  } LIMIT 1`;
  const data = await fetchJsonSafe(
    `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(sparql)}`,
    3000
  );
  const row = data?.results?.bindings?.[0];
  return row?.tmdbTv?.value || row?.tmdbMv?.value || '';
}

const TMDB_API_KEY = process.env.TMDB_API_KEY || '61e2290429798c561450eb56b26de19b';

interface TmdbFindDetails {
  tmdbId: string;
  originalLanguage: string;
  originalTitle: string;
  isSeries: boolean;
  posterUrl: string;
  synopsis: string;
}

const tmdbFindCache = new Map<string, { details: TmdbFindDetails; expiresAt: number }>();

async function lookupTmdbFindDetails(
  imdbId: string,
  mediaType: MediaType
): Promise<TmdbFindDetails | null> {
  if (!imdbId || !imdbId.startsWith('tt')) return null;
  const cacheKey = `${imdbId}:${mediaType === 'movie' ? 'm' : 'tv'}`;
  const cached = tmdbFindCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.details;
  }
  const url = `https://api.themoviedb.org/3/find/${encodeURIComponent(imdbId)}?api_key=${encodeURIComponent(
    TMDB_API_KEY
  )}&external_source=imdb_id`;
  const data = await fetchJsonSafe(url, 3800);
  if (!data) return null;
  const tvObj = data?.tv_results?.[0] || null;
  const movieObj = data?.movie_results?.[0] || null;
  const pickedObj =
    mediaType === 'movie' ? movieObj || tvObj : tvObj || movieObj;
  if (!pickedObj?.id) return null;
  const isSeries = pickedObj === tvObj;
  const details: TmdbFindDetails = {
    tmdbId: String(pickedObj.id),
    originalLanguage: String(pickedObj.original_language || '').trim().toLowerCase(),
    originalTitle: String(pickedObj.original_name || pickedObj.original_title || pickedObj.name || pickedObj.title || '').trim(),
    isSeries,
    posterUrl: pickedObj.poster_path ? `https://image.tmdb.org/t/p/w500${pickedObj.poster_path}` : '',
    synopsis: typeof pickedObj.overview === 'string' ? pickedObj.overview : '',
  };
  tmdbFindCache.set(cacheKey, { details, expiresAt: Date.now() + 6 * 3600_000 });
  return details;
}

async function lookupTmdbByImdbId(imdbId: string, mediaType: MediaType): Promise<string> {
  const details = await lookupTmdbFindDetails(imdbId, mediaType);
  return details?.tmdbId || '';
}

async function lookupTmdbSearchFallback(params: {
  query: string;
  preferType: MediaType;
  typeExplicit: boolean;
  excludeSet?: Set<string>;
  yearEstimate?: number | null;
  allowArabicQuery?: boolean;
}): Promise<{
  tmdbId: string;
  imdbId: string;
  title: string;
  originalTitle: string;
  originalLanguage: string;
  year: number;
  isSeries: boolean;
  posterUrl: string;
  synopsis: string;
} | null> {
  const { query = '', preferType, typeExplicit, excludeSet = new Set(), yearEstimate, allowArabicQuery = false } = params;
  const trimmedQuery = String(query || '').trim();
  if (!trimmedQuery) return null;
  const isAr = hasArabicScript(trimmedQuery);
  if (isAr && !allowArabicQuery) return null;

  const endpoint = typeExplicit
    ? preferType === 'movie'
      ? 'search/movie'
      : 'search/tv'
    : 'search/multi';
  const langParam = isAr ? '&language=ar' : '';
  const strippedTrail = trimmedQuery.replace(/\s+(?:الجزء|جزء|الموسم|موسم)?\s*\d{1,2}$/, '').trim();
  const baseVariants = isAr ? buildMySeedSearchVariants(trimmedQuery, preferType, 1) : [];
  const queryCands = Array.from(
    new Set([trimmedQuery, strippedTrail, ...baseVariants].filter(Boolean))
  ).slice(0, isAr ? 4 : 2);

  let results: any[] = [];
  let effectiveNormQuery = normalizeMatchKey(trimmedQuery);
  for (const qc of queryCands) {
    const url = `https://api.themoviedb.org/3/${endpoint}?api_key=${encodeURIComponent(
      TMDB_API_KEY
    )}${langParam}&query=${encodeURIComponent(qc)}&include_adult=false`;
    const data = await fetchJsonSafe(url, 3800);
    const list: any[] = Array.isArray(data?.results) ? data.results : [];
    const filteredList = list.filter((r) => {
      const mt = r?.media_type || (preferType === 'movie' ? 'movie' : 'tv');
      if (mt !== 'tv' && mt !== 'movie') return false;
      const title = String(r?.name || r?.title || r?.original_name || r?.original_title || '');
      if (!title || isExcludedCandidate(excludeSet, `tmdb_${r.id}`, String(r.id), title)) {
        return false;
      }
      if (isAr && hasArabicScript(title)) {
        return computeArabicTitleOverlap(qc, title).ratio >= 0.5;
      }
      return true;
    });
    if (filteredList.length > 0) {
      results = filteredList;
      effectiveNormQuery = normalizeMatchKey(qc);
      break;
    }
  }
  if (results.length === 0) return null;

  results.sort((a, b) => {
    const aTitle = normalizeMatchKey(String(a?.name || a?.title || ''));
    const bTitle = normalizeMatchKey(String(b?.name || b?.title || ''));
    const aExact = aTitle === effectiveNormQuery ? 1 : 0;
    const bExact = bTitle === effectiveNormQuery ? 1 : 0;
    if (aExact !== bExact) return bExact - aExact;
    if (yearEstimate) {
      const aYear = parseInt(String(a?.first_air_date || a?.release_date || '').slice(0, 4), 10) || 0;
      const bYear = parseInt(String(b?.first_air_date || b?.release_date || '').slice(0, 4), 10) || 0;
      const diff = Math.abs(aYear - yearEstimate) - Math.abs(bYear - yearEstimate);
      if (diff !== 0) return diff;
    }
    return (Number(b?.popularity) || 0) - (Number(a?.popularity) || 0);
  });

  const best = results[0];
  const isSeries = (best.media_type || (preferType === 'movie' ? 'movie' : 'tv')) === 'tv';
  const ext = await fetchJsonSafe(
    `https://api.themoviedb.org/3/${isSeries ? 'tv' : 'movie'}/${best.id}/external_ids?api_key=${encodeURIComponent(TMDB_API_KEY)}`,
    3200
  );
  return {
    tmdbId: String(best.id),
    imdbId: typeof ext?.imdb_id === 'string' && /^tt\d+$/.test(ext.imdb_id) ? ext.imdb_id : '',
    title: String(best.name || best.title || trimmedQuery),
    originalTitle: String(best.original_name || best.original_title || best.name || best.title || trimmedQuery),
    originalLanguage: String(best.original_language || '').trim().toLowerCase(),
    year: parseInt(String(best.first_air_date || best.release_date || '').slice(0, 4), 10) || 0,
    isSeries,
    posterUrl: best.poster_path ? `https://image.tmdb.org/t/p/w500${best.poster_path}` : '',
    synopsis: typeof best.overview === 'string' ? best.overview : '',
  };
}

async function resolveTmdbId(params: {
  imdbId: string;
  mediaType: MediaType;
  malId?: number;
  anilistId?: number;
  knownTmdbId?: string;
  cinemetaTmdbId?: string;
}): Promise<ResolvedIdsResult> {
  const { imdbId, mediaType, malId, anilistId, knownTmdbId, cinemetaTmdbId } = params;
  if (knownTmdbId && /^\d+$/.test(knownTmdbId.trim())) {
    return { tmdbId: knownTmdbId.trim(), imdbId };
  }

  if (mediaType === 'anime' || malId || anilistId) {
    const fribb = await lookupAnimeTmdbFromFribb({ imdbId, malId, anilistId });
    if (fribb.tmdbId) return fribb;
  }

  if (imdbId && imdbId.startsWith('tt')) {
    // Authoritative TMDB /find overrides corrupt Cinemeta moviedb_id values (e.g. tt3581920 returned 502119 instead of 100088)
    const directTmdb = await lookupTmdbByImdbId(imdbId, mediaType);
    if (directTmdb) return { tmdbId: directTmdb, imdbId };

    if (cinemetaTmdbId && /^\d+$/.test(cinemetaTmdbId.trim())) {
      return { tmdbId: cinemetaTmdbId.trim(), imdbId };
    }

    const cmMeta =
      (await lookupCinemetaMeta(imdbId, mediaType === 'movie')) ||
      (await lookupCinemetaMeta(imdbId, mediaType !== 'movie'));
    const cmTmdb = cmMeta?.moviedb_id ? String(cmMeta.moviedb_id).trim() : '';
    if (cmTmdb && /^\d+$/.test(cmTmdb)) {
      return { tmdbId: cmTmdb, imdbId };
    }

    const wdTmdb = await lookupTmdbFromWikidata(imdbId);
    if (wdTmdb) return { tmdbId: wdTmdb, imdbId };
  } else if (cinemetaTmdbId && /^\d+$/.test(cinemetaTmdbId.trim())) {
    return { tmdbId: cinemetaTmdbId.trim(), imdbId };
  }

  return { tmdbId: '', imdbId };
}

interface ImdbSuggestionMatch {
  imdbId: string;
  title: string;
  year: number;
  posterUrl: string;
  isSeries: boolean;
}

function tokenizeTitleWords(raw: string): string[] {
  const stop = new Set(['the', 'a', 'an', 'of', 'in', 'on', 'at', 'to', 'and', 'or']);
  return raw
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 2 && !stop.has(w));
}

function hasExplicitSequelNumber(raw: string): boolean {
  return /(?:^|\s)(?:2|3|4|ii|iii|iv|part\s*[234]|الجزء\s*(?:الثاني|الثالث|2|3))(?:\s|$)/i.test(raw);
}

async function lookupImdbSuggestionSingle(
  query: string,
  preferType: MediaType,
  excludeSet: Set<string> = new Set(),
  yearEstimate?: number | null,
  typeExplicit = false
): Promise<ImdbSuggestionMatch | null> {
  const safeQuery = String(query || '').trim();
  if (!safeQuery || hasArabicScript(safeQuery)) return null;

  const cleaned = safeQuery
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .trim()
    .replace(/\s+/g, '_');
  if (!cleaned) return null;
  const asciiFirst = /^[a-z0-9]/.test(cleaned[0]) ? cleaned[0] : 'x';
  const url = `https://v3.sg.media-imdb.com/suggestion/${asciiFirst}/${encodeURIComponent(cleaned)}.json`;
  const data = await fetchJsonSafe(url, 4500);
  const list: any[] = data?.d ?? [];
  const validItems = list.filter(
    (item) =>
      typeof item?.id === 'string' &&
      /^tt\d+$/.test(item.id) &&
      !isExcludedCandidate(excludeSet, item.id, item.l)
  );
  if (validItems.length === 0) return null;

  const wantSeries = preferType !== 'movie';
  const normQuery = normalizeMatchKey(query);
  const queryWords = tokenizeTitleWords(query);
  const queryWantsSequel = hasExplicitSequelNumber(query);

  const scored = validItems.map((item, idx) => {
    const qid = String(item.qid || '');
    const isTv = /tvSeries|tvMiniSeries|tv\s*series|miniseries/i.test(qid);
    const isMovie = qid === 'movie' || qid === 'tvMovie';
    const isShortOrEpisode = /short|video|tvEpisode|podcast/i.test(qid);
    const itemTitle = String(item.l || '');
    const normItem = normalizeMatchKey(itemTitle);
    const itemWords = tokenizeTitleWords(itemTitle);
    const itemYear = Number(item.y) || 0;
    const rank = Number(item.rank) || 999999;

    let score = 0;
    let matchedCount = 0;

    // 1. Word-level & exact title matching
    if (normQuery && normItem === normQuery) {
      score += 140;
      matchedCount = Math.max(1, queryWords.length);
    } else if (normQuery && normItem.startsWith(normQuery)) {
      score += 65;
      matchedCount = Math.max(1, queryWords.length);
    }

    if (queryWords.length > 0) {
      const matched = queryWords.filter(
        (qw) => itemWords.includes(qw) || (qw.length >= 4 && normItem.includes(qw))
      ).length;
      matchedCount = Math.max(matchedCount, matched);
      const ratio = matched / queryWords.length;
      score += Math.round(ratio * 120);
      if (queryWords.length >= 2 && ratio < 0.65) {
        score -= 95;
      }
      const extraWords = Math.max(0, itemWords.length - queryWords.length);
      score -= Math.min(40, extraWords * 9);
    }

    // Penalize unsolicited sequels ("2", "3") when user searched the base title
    if (!queryWantsSequel && hasExplicitSequelNumber(itemTitle)) {
      score -= 48;
    }

    // 2. IMDb popularity weighting (ensures flagship TV like Severance #175 beats obscure 2006 movies #10000!)
    if (rank <= 500) score += 52;
    else if (rank <= 2000) score += 38;
    else if (rank <= 8000) score += 22;
    else if (rank <= 25000) score += 8;
    else if (rank > 60000) score -= 18;

    if (isShortOrEpisode) score -= 45;

    // 3. Media type alignment — ONLY enforce strongly when explicitly requested; when auto/ambiguous do not bias movies over flagship series
    if (typeExplicit) {
      if (wantSeries ? isTv : isMovie) score += 105;
      else if (isTv || isMovie) score -= 45;
    } else if (!qid) {
      score -= 8;
    }

    if (yearEstimate && itemYear) {
      if (itemYear === yearEstimate) score += 55;
      else if (Math.abs(itemYear - yearEstimate) <= 1) score += 25;
    }

    if (item.i?.imageUrl) score += 6;
    score += Math.max(0, 10 - idx * 2);

    return { item, score, isTv, matchedCount };
  });

  scored.sort((a, b) => b.score - a.score);
  const top = scored[0];
  if (!top || (queryWords.length > 0 && top.matchedCount === 0) || top.score < 35) {
    return null;
  }
  const best = top.item;
  const bestQid = String(best.qid || '');

  return {
    imdbId: best.id,
    title: best.l || query,
    year: Number(best.y) || 0,
    posterUrl: best.i?.imageUrl || '',
    isSeries: /tvSeries|tvMiniSeries|tv|series|miniseries/i.test(bestQid),
  };
}

async function lookupCinemetaCatalogFallback(
  query: string,
  preferType: MediaType,
  excludeSet: Set<string> = new Set(),
  yearEstimate?: number | null,
  typeExplicit = false
): Promise<ImdbSuggestionMatch | null> {
  const kinds: Array<'movie' | 'series'> = typeExplicit
    ? preferType === 'movie'
      ? ['movie', 'series']
      : ['series', 'movie']
    : ['series', 'movie'];
  const normQuery = normalizeMatchKey(query);
  const queryWantsSequel = hasExplicitSequelNumber(query);

  const allHits: Array<{ hit: any; kind: 'movie' | 'series'; score: number }> = [];
  await Promise.all(
    kinds.map(async (kind) => {
      const data = await fetchJsonSafe(
        `https://v3-cinemeta.strem.io/catalog/${kind}/top/search=${encodeURIComponent(query)}.json`,
        4500
      );
      const metas: any[] = Array.isArray(data?.metas) ? data.metas : [];
      const valid = metas.filter(
        (m) =>
          typeof (m?.imdb_id || m?.id) === 'string' &&
          /^tt\d+$/.test(String(m.imdb_id || m.id)) &&
          !isExcludedCandidate(excludeSet, m.imdb_id || m.id, m.name)
      );
      valid.forEach((m, idx) => {
        const name = String(m.name || '');
        let score = normalizeMatchKey(name) === normQuery ? 100 : 40;
        if (!queryWantsSequel && hasExplicitSequelNumber(name)) score -= 40;
        if (typeExplicit && ((preferType === 'movie') === (kind === 'movie'))) score += 35;
        if (yearEstimate) {
          const y = parseInt(String(m.releaseInfo || ''), 10) || 0;
          if (y === yearEstimate) score += 45;
        }
        score += Math.max(0, 12 - idx * 2);
        allHits.push({ hit: m, kind, score });
      });
    })
  );

  if (allHits.length === 0) return null;
  allHits.sort((a, b) => b.score - a.score);
  const { hit, kind } = allHits[0];
  return {
    imdbId: String(hit.imdb_id || hit.id),
    title: String(hit.name || query),
    year: parseInt(String(hit.releaseInfo || ''), 10) || 0,
    posterUrl: typeof hit.poster === 'string' ? hit.poster : '',
    isSeries: kind === 'series',
  };
}

async function lookupImdbSuggestion(
  query: string,
  preferType: MediaType,
  variants: string[] = [],
  excludeSet: Set<string> = new Set(),
  yearEstimate?: number | null,
  typeExplicit = false
): Promise<ImdbSuggestionMatch | null> {
  const candidates = Array.from(new Set([query, ...variants].map((s) => s.trim()).filter(Boolean)));
  for (const candidate of candidates) {
    const match = await lookupImdbSuggestionSingle(
      candidate,
      preferType,
      excludeSet,
      yearEstimate,
      typeExplicit
    );
    if (match) return match;
  }
  return null;
}

interface WikiArabicResult {
  title: string;
  synopsis: string;
  posterUrl: string;
  imdbId: string;
  tmdbId: string;
  detectedType?: MediaType;
  year: number | null;
  episodesCount: number | null;
  seasonsCount: number | null;
}

function computeArabicTitleOverlap(query: string, candidate: string): {
  ratio: number;
  exact: boolean;
  prefix: boolean;
  extraTokens: number;
} {
  const qNorm = normalizeArabicText(query);
  const cNorm = normalizeArabicText(candidate);
  if (!qNorm || !cNorm) {
    return { ratio: 0, exact: false, prefix: false, extraTokens: 0 };
  }
  const qCore = tokenizeCoreArabicTitle(query);
  const cCore = tokenizeCoreArabicTitle(candidate);
  if (qCore.length === 0 || cCore.length === 0) {
    const exact = qNorm === cNorm;
    const prefix = cNorm.startsWith(qNorm) || qNorm.startsWith(cNorm);
    return { ratio: exact ? 1 : prefix ? 0.8 : 0, exact, prefix, extraTokens: 0 };
  }

  const qJoin = qCore.map(stripArabicAlPrefix).join('');
  const cJoin = cCore.map(stripArabicAlPrefix).join('');
  const exact = qJoin === cJoin;
  const prefix = cJoin.startsWith(qJoin) || qJoin.startsWith(cJoin);

  const matched = qCore.filter((qt) => {
    const qs = stripArabicAlPrefix(qt);
    return cCore.some((ct) => {
      const cs = stripArabicAlPrefix(ct);
      return ct === qt || cs === qs || (qs.length >= 4 && cs === qs);
    });
  }).length;

  const ratio = matched / qCore.length;
  const extraTokens = cCore.filter(
    (ct) => !qCore.some((qt) => stripArabicAlPrefix(qt) === stripArabicAlPrefix(ct))
  ).length;

  return { ratio, exact, prefix, extraTokens };
}

async function lookupArabicWikipediaAndWikidata(
  queries: string[],
  preferType: MediaType,
  typeExplicit: boolean,
  excludeSet: Set<string> = new Set()
): Promise<WikiArabicResult | null> {
  const uniqueQueries = Array.from(new Set(queries.map((q) => q.trim()).filter(Boolean))).slice(0, 3);
  const nonMediaDescRe = /توضيح|ممثل|ممثلة|مخرج|مغني|مؤلف|لاعب|طائفة|قبيلة|قناة\s|إذاعة|اذاعة|صحيفة|جريدة|رياضيات|نادي|قرية|محافظة|مدينة|أغنية|اغنية/;
  const mediaHintRe = /فيلم|فلم|مسلسل|رسوم|كرتون|حلقات|رمضان|بطولة/;

  for (const q of uniqueQueries) {
    const qNormClean = q.replace(/\b(?:مسلسل|فيلم|فلم|كرتون)\b/gi, '').trim() || q;
    const searchData = await fetchJsonSafe(
      `https://ar.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}&srlimit=8&format=json&utf8=1`,
      4500
    );
    let results: any[] = searchData?.query?.search ?? [];
    if (
      results.length === 0 ||
      !results.some((r) => mediaHintRe.test(`${r.title} ${r.snippet || ''}`))
    ) {
      const typeHints =
        typeExplicit && preferType === 'movie'
          ? ['فيلم']
          : typeExplicit
          ? ['مسلسل']
          : ['مسلسل', 'فيلم'];
      const typedResponses = await Promise.all(
        typeHints.map((hint) =>
          fetchJsonSafe(
            `https://ar.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(`${qNormClean} ${hint}`)}&srlimit=5&format=json&utf8=1`,
            4500
          )
        )
      );
      const seenTitles = new Set(results.map((r) => String(r.title)));
      for (const td of typedResponses) {
        const typedList: any[] = td?.query?.search ?? [];
        for (const r of typedList) {
          const t = String(r?.title || '');
          if (t && !seenTitles.has(t)) {
            seenTitles.add(t);
            results.push(r);
          }
        }
      }
    }
    if (results.length === 0) continue;

    const queryWantsSequel = hasExplicitSequelNumber(qNormClean);

    const scoredResults = results.map((r, idx) => {
      const titleStr = String(r.title || '');
      const cleanTitle = titleStr.replace(/\s*\([^)]+\)\s*$/, '').trim();
      const snippetClean = String(r.snippet || '').replace(/<[^>]+>/g, '');
      const combined = `${titleStr} ${snippetClean}`;
      const overlap = computeArabicTitleOverlap(qNormClean, cleanTitle);

      let score = Math.max(0, 12 - idx * 1.5);
      if (overlap.exact) score += 90;
      else if (overlap.ratio >= 1) score += 65;
      else if (overlap.ratio >= 0.6) score += Math.round(overlap.ratio * 45);
      else score -= 120; // reject unrelated pages such as "الغسانية" or "القصة الكاملة"

      score -= Math.min(40, overlap.extraTokens * 12);

      if (mediaHintRe.test(combined)) score += 40;
      if (/\(مسلسل\)|\(فلم\)|\(فيلم\)/.test(titleStr)) score += 45;
      if (/\((?:الموسم|موسم|الحلقة|حلقة)\s*\d+\)/.test(titleStr)) score -= 60;
      if (typeExplicit) {
        if (preferType === 'movie' && /\(فلم\)|\(فيلم\)|فيلم/.test(combined)) score += 28;
        if (preferType !== 'movie' && /\(مسلسل\)|مسلسل|حلقات/.test(combined)) score += 28;
      }
      if (!queryWantsSequel && hasExplicitSequelNumber(cleanTitle)) score -= 42;
      const nonMediaSubjectRe =
        /(?:^|(?:هو|هي)\s*)(?:توضيح|ممثل|ممثلة|مخرج|مغني|مؤلف|لاعب|طائفة|قبيلة|قناة\s|إذاعة|اذاعة|صحيفة|جريدة|رياضيات|نادي|قرية|محافظة|مدينة|أغنية|اغنية)/;
      if (
        (nonMediaSubjectRe.test(titleStr) ||
          nonMediaSubjectRe.test(snippetClean.slice(0, 70)) ||
          (!mediaHintRe.test(combined) && nonMediaDescRe.test(combined))) &&
        !/\(مسلسل\)|\(فلم\)|\(فيلم\)/.test(titleStr)
      ) {
        score -= 95;
      }
      return { page: r, cleanTitle, score, overlap };
    });

    scoredResults.sort((a, b) => b.score - a.score);

    for (const { page, cleanTitle, score, overlap } of scoredResults) {
      if (!page?.title || score < 30 || overlap.ratio < 0.5) continue;
      if (isExcludedCandidate(excludeSet, page.title, cleanTitle)) continue;
      if (/\(توضيح\)/.test(String(page.title))) continue;

      const summary = await fetchJsonSafe(
        `https://ar.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(page.title)}`,
        4500
      );
      if (!summary) continue;

      const summaryDesc = `${summary.description || ''} ${summary.extract || ''}`;
      const summaryTypeHeader = String(summary.description || '');
      const hasExplicitMediaBadge = /\(مسلسل\)|\(فلم\)|\(فيلم\)/.test(String(page.title));
      if (!hasExplicitMediaBadge && !mediaHintRe.test(summaryDesc)) {
        continue;
      }
      if (
        nonMediaDescRe.test(summaryTypeHeader) &&
        !mediaHintRe.test(summaryTypeHeader) &&
        !hasExplicitMediaBadge
      ) {
        continue;
      }

      let imdbId = '';
      let tmdbId = '';
      let year: number | null = null;
      let episodesCount: number | null = null;
      let seasonsCount: number | null = null;
      let detectedType: MediaType | undefined =
        /\(مسلسل\)/.test(String(page.title)) || /^مسلسل\b|مسلسل تلفزيوني/.test(summaryDesc)
          ? 'series'
          : /\(فلم\)|\(فيلم\)/.test(String(page.title)) || /^فيلم\b|^فلم\b|فيلم مصري|فيلم كوميدي|فيلم أكشن|فيلم دراما/.test(summaryDesc)
          ? 'movie'
          : undefined;

      if (typeExplicit && preferType === 'movie' && detectedType === 'series') continue;
      if (typeExplicit && preferType !== 'movie' && detectedType === 'movie') continue;

      const yearFromDesc = summaryDesc.match(/(?:عام|سنة|إنتاج|عرض)\s*(19\d{2}|20\d{2})\b/);
      if (yearFromDesc) year = parseInt(yearFromDesc[1], 10);
      const epsFromDesc = summaryDesc.match(/(\d{1,3})\s*حلقة/);
      if (epsFromDesc) {
        const parsedEps = parseInt(epsFromDesc[1], 10);
        if (parsedEps > 0 && parsedEps <= 300) episodesCount = parsedEps;
      }

      let posterUrl = summary.originalimage?.source || summary.thumbnail?.source || '';

      const qid = typeof summary.wikibase_item === 'string' ? summary.wikibase_item : '';
      let isHumanOrNonMedia = false;
      if (qid) {
        const wd = await fetchJsonSafe(
          `https://www.wikidata.org/wiki/Special:EntityData/${encodeURIComponent(qid)}.json`,
          4000
        );
        const claims = wd?.entities?.[qid]?.claims;
        if (claims) {
          const p31Ids: string[] = (claims.P31 || [])
            .map((x: any) => x?.mainsnak?.datavalue?.value?.id)
            .filter(Boolean);
          // Reject humans (Q5), TV channels (Q1616075), places, or bands
          if (
            p31Ids.includes('Q5') ||
            p31Ids.includes('Q1616075') ||
            (claims.P106 && !p31Ids.includes('Q11424') && !p31Ids.includes('Q5398426'))
          ) {
            isHumanOrNonMedia = true;
          }
          if (p31Ids.includes('Q5398426') || p31Ids.includes('Q506240')) {
            detectedType = 'series';
          } else if (p31Ids.includes('Q11424')) {
            detectedType = 'movie';
          }

          const strClaim = (prop: string) =>
            claims[prop]?.[0]?.mainsnak?.datavalue?.value;
          const numClaim = (prop: string) => {
            const amt = claims[prop]?.[0]?.mainsnak?.datavalue?.value?.amount;
            return amt ? parseInt(String(amt).replace('+', ''), 10) : null;
          };
          const timeClaim = (prop: string) => {
            const t = claims[prop]?.[0]?.mainsnak?.datavalue?.value?.time;
            const m = typeof t === 'string' ? t.match(/(\d{4})/) : null;
            return m ? parseInt(m[1], 10) : null;
          };

          const rawImdb = String(strClaim('P345') || '').trim();
          imdbId = /^tt\d+$/.test(rawImdb) ? rawImdb : '';
          tmdbId = strClaim('P4985') || strClaim('P4947') || '';
          episodesCount = numClaim('P1113') || episodesCount;
          seasonsCount = numClaim('P2437') || seasonsCount;
          year = timeClaim('P577') || timeClaim('P580') || year;

          if (!posterUrl) {
            const fileName = strClaim('P18');
            if (typeof fileName === 'string' && fileName) {
              posterUrl = `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(fileName)}?width=600`;
            }
          }
        }
      }

      if (isHumanOrNonMedia) continue;
      if (isExcludedCandidate(excludeSet, imdbId, tmdbId)) continue;

      return {
        title: cleanTitle,
        synopsis: typeof summary.extract === 'string' ? summary.extract.slice(0, 600) : '',
        posterUrl,
        imdbId,
        tmdbId,
        detectedType,
        year,
        episodesCount,
        seasonsCount,
      };
    }
  }
  return null;
}

interface ElCinemaArabicResult {
  title: string;
  altTitles: string[];
  posterUrl: string;
  synopsis: string;
  year: number | null;
  mediaType?: MediaType;
  episodesCount: number | null;
}

async function lookupElCinemaArabicWork(
  queries: string[],
  preferType: MediaType,
  typeExplicit: boolean,
  excludeSet: Set<string> = new Set()
): Promise<ElCinemaArabicResult | null> {
  const uniqueQueries = Array.from(new Set(queries.map((q) => q.trim()).filter(Boolean))).slice(0, 3);
  for (const q of uniqueQueries) {
    try {
      const res = await fetch(`https://elcinema.com/search/?q=${encodeURIComponent(q)}`, {
        signal: AbortSignal.timeout(4500),
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
          'Accept-Language': 'ar,en;q=0.8',
        },
      });
      if (!res.ok) continue;
      const html = await res.text();
      const queryWantsSequel = hasExplicitSequelNumber(q);

      const workMatches = Array.from(
        html.matchAll(/href="(\/work\/\d+\/?)"[^>]*>([^<]+)<\/a>/gi)
      ).map((m, idx) => {
        const path = m[1];
        const title = decodeHtmlEntities(m[2] || '').trim();
        const overlap = computeArabicTitleOverlap(q, title);
        let score = Math.max(0, 10 - idx);
        if (overlap.exact) score += 100;
        else if (overlap.ratio >= 1) score += 70;
        else if (overlap.ratio >= 0.6) score += Math.round(overlap.ratio * 45);
        else score -= 120;
        score -= Math.min(35, overlap.extraTokens * 10);
        if (!queryWantsSequel && hasExplicitSequelNumber(title)) score -= 40;
        return { path, title, score, overlap };
      });

      workMatches.sort((a, b) => b.score - a.score);
      const validMatches = workMatches.filter(
        (w) =>
          w.title &&
          w.score >= 35 &&
          w.overlap.ratio >= 0.5 &&
          !isExcludedCandidate(excludeSet, w.title)
      );
      if (validMatches.length === 0) continue;

      const altTitles = Array.from(new Set(validMatches.map((w) => w.title))).slice(0, 4);

      for (const chosen of validMatches.slice(0, 3)) {
        const workRes = await fetch(`https://elcinema.com${chosen.path}`, {
          signal: AbortSignal.timeout(4500),
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
            'Accept-Language': 'ar,en;q=0.8',
          },
        });
        if (!workRes.ok) continue;
        const workHtml = await workRes.text();
        const ogImg =
          workHtml.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
          '';
        const ogDesc =
          workHtml.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
          '';
        const pageTitle = workHtml.match(/<title>([^<]+)<\/title>/i)?.[1] || chosen.title;
        const yearMatch = `${pageTitle} ${ogDesc}`.match(/\b(19\d{2}|20\d{2})\b/);
        const isSeriesPage = /مسلسل/.test(`${pageTitle} ${ogDesc}`);
        const isMoviePage = /فيلم/.test(`${pageTitle} ${ogDesc}`);

        if (typeExplicit && preferType === 'movie' && isSeriesPage && !isMoviePage) continue;
        if (typeExplicit && preferType !== 'movie' && isMoviePage && !isSeriesPage) continue;

        const epsMatch = workHtml.match(/(\d{1,3})\s*حلقة/);
        const episodesCount = epsMatch ? parseInt(epsMatch[1], 10) : null;
        const cleanOgImg = ogImg && !/default|placeholder|no_image/i.test(ogImg) ? ogImg : '';

        return {
          title: chosen.title,
          altTitles,
          posterUrl: cleanOgImg,
          synopsis: decodeHtmlEntities(ogDesc).slice(0, 400),
          year: yearMatch ? parseInt(yearMatch[1], 10) : null,
          mediaType: isSeriesPage ? 'series' : isMoviePage ? 'movie' : undefined,
          episodesCount: episodesCount && episodesCount <= 300 ? episodesCount : null,
        };
      }
    } catch {
      // ignore elcinema network hiccup
    }
  }
  return null;
}

const cinemetaMetaCache = new Map<string, { meta: any | null; expiresAt: number }>();

async function lookupCinemetaMeta(
  imdbId: string,
  isMovie: boolean
): Promise<any | null> {
  if (!imdbId || !imdbId.startsWith('tt')) return null;
  const kind = isMovie ? 'movie' : 'series';
  const cacheKey = `${kind}:${imdbId}`;
  const cached = cinemetaMetaCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.meta;
  }
  const data = await fetchJsonSafe(
    `https://v3-cinemeta.strem.io/meta/${kind}/${imdbId}.json`,
    5000
  );
  const meta = data?.meta ?? null;
  if (!meta) {
    setBoundedMap(cinemetaMetaCache, cacheKey, { meta: null, expiresAt: Date.now() + 2 * 60_000 }, 300);
    return null;
  }
  const returnedId = String(meta.imdb_id || meta.id || '').trim();
  if (returnedId && returnedId.startsWith('tt') && returnedId !== imdbId) {
    setBoundedMap(cinemetaMetaCache, cacheKey, { meta: null, expiresAt: Date.now() + 2 * 60_000 }, 300);
    return null;
  }
  setBoundedMap(cinemetaMetaCache, cacheKey, { meta, expiresAt: Date.now() + 15 * 60_000 }, 300);
  return meta;
}

interface AniListResult {
  id: number;
  idMal: number | null;
  format: string;
  title: string;
  banner: string;
  poster: string;
  year: number | null;
  episodes: number | null;
  synopsis: string;
  relatedWorks: RelatedMediaItem[];
}

function mapAniListEdgeToRelated(edge: any): RelatedMediaItem | null {
  const node = edge?.node;
  if (!node || node.type !== 'ANIME') return null;
  const relType = String(edge.relationType || 'OTHER');
  if (!['SEQUEL', 'PREQUEL', 'SIDE_STORY', 'PARENT', 'ALTERNATIVE'].includes(relType)) {
    return null;
  }
  const title = node.title?.english || node.title?.romaji || '';
  if (!title || /trailer|commercial|pv\b|cm\b/i.test(title)) return null;
  const format = String(node.format || 'TV');
  if (format === 'MUSIC' || (format === 'SPECIAL' && !node.episodes && !node.seasonYear)) {
    return null;
  }

  const isMovie = format === 'MOVIE';
  const normalizedRel: RelatedMediaItem['relationType'] = isMovie
    ? 'MOVIE'
    : relType === 'SEQUEL'
    ? 'SEQUEL'
    : relType === 'PREQUEL'
    ? 'PREQUEL'
    : relType === 'SIDE_STORY'
    ? 'SIDE_STORY'
    : 'OTHER';

  const relationLabel = isMovie
    ? 'فيلم مرتبط'
    : relType === 'SEQUEL'
    ? 'موسم / جزء مكمل'
    : relType === 'PREQUEL'
    ? 'جزء سابق'
    : format === 'OVA' || format === 'ONA'
    ? `حلقات ${format}`
    : 'عمل مرتبط';

  return {
    anilistId: node.id,
    malId: node.idMal ?? null,
    title,
    mediaType: isMovie ? 'movie' : 'anime',
    format,
    relationType: normalizedRel,
    relationLabel,
    year: node.seasonYear ?? null,
    episodes: node.episodes ?? (isMovie ? 1 : null),
    posterUrl: node.coverImage?.extraLarge || node.coverImage?.large || '',
  };
}

let anilistActiveCount = 0;
const anilistWaiters: Array<() => void> = [];

async function withAniListPermit<T>(task: () => Promise<T>): Promise<T> {
  if (anilistActiveCount >= 3) {
    await new Promise<void>((resolve) => anilistWaiters.push(resolve));
  }
  anilistActiveCount++;
  try {
    return await task();
  } finally {
    anilistActiveCount--;
    const next = anilistWaiters.shift();
    if (next) next();
  }
}

async function queryAniListRaw(params: {
  title?: string;
  anilistId?: number;
  excludeSet?: Set<string>;
}): Promise<any | null> {
  const byId = typeof params.anilistId === 'number' && params.anilistId > 0;
  if (!byId && !String(params.title || '').trim()) return null;
  const excludeSet = params.excludeSet || new Set<string>();
  const query = byId
    ? `query ($id: Int) {
        Media(id: $id, type: ANIME) {
          id idMal format
          title { english romaji native }
          seasonYear episodes description(asHtml: false)
          bannerImage coverImage { extraLarge large }
          relations {
            edges {
              relationType
              node {
                id idMal type format episodes seasonYear
                title { english romaji native }
                coverImage { extraLarge large }
              }
            }
          }
        }
      }`
    : `query ($search: String) {
        Page(perPage: 10) {
          media(search: $search, type: ANIME, sort: POPULARITY_DESC) {
            id idMal format
            title { english romaji native }
            seasonYear episodes description(asHtml: false)
            bannerImage coverImage { extraLarge large }
            relations {
              edges {
                relationType
                node {
                  id idMal type format episodes seasonYear
                  title { english romaji native }
                  coverImage { extraLarge large }
                }
              }
            }
          }
        }
      }`;

  return withAniListPermit(async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch('https://graphql.anilist.co', {
          method: 'POST',
          signal: AbortSignal.timeout(5000),
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            query,
            variables: byId ? { id: params.anilistId } : { search: params.title },
          }),
        });
        if (res.status === 429 || res.status >= 500) {
          await res.body?.cancel().catch(() => {});
          if (attempt === 0) {
            await new Promise((r) => setTimeout(r, 450));
            continue;
          }
          return null;
        }
        if (!res.ok) return null;
        const json = await res.json();
        if (byId) return json?.data?.Media ?? null;
        const list: any[] = json?.data?.Page?.media ?? [];
        return (
          list.find(
            (m) =>
              !isExcludedCandidate(
                excludeSet,
                m?.id,
                m?.title?.english,
                m?.title?.romaji,
                m?.title?.native
              )
          ) ?? null
        );
      } catch {
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 250));
          continue;
        }
        return null;
      }
    }
    return null;
  });
}

async function lookupAniListAnime(params: {
  title?: string;
  anilistId?: number;
  includeSequelChain?: boolean;
  excludeSet?: Set<string>;
}): Promise<AniListResult | null> {
  const m = await queryAniListRaw(params);
  if (!m) return null;

  const seenIds = new Set<number>([m.id]);
  const related: RelatedMediaItem[] = [];

  for (const edge of m.relations?.edges ?? []) {
    const item = mapAniListEdgeToRelated(edge);
    if (item && !seenIds.has(item.anilistId)) {
      seenIds.add(item.anilistId);
      related.push(item);
    }
  }

  // Follow up to 2 sequel hops in parallel so multi-part sequels (e.g. Bleach TYBW Part 1 -> 2 -> 3) are all surfaced
  if (params.includeSequelChain !== false) {
    let nextSequel = related.find(
      (r) => r.relationType === 'SEQUEL' && r.mediaType !== 'movie'
    );
    for (let hop = 0; hop < 3 && nextSequel; hop++) {
      const sequelRaw = await queryAniListRaw({ anilistId: nextSequel.anilistId });
      let deeperSequel: RelatedMediaItem | undefined;
      for (const edge of sequelRaw?.relations?.edges ?? []) {
        const item = mapAniListEdgeToRelated(edge);
        if (item && !seenIds.has(item.anilistId)) {
          seenIds.add(item.anilistId);
          related.push(item);
          if (item.relationType === 'SEQUEL' && item.mediaType !== 'movie' && !deeperSequel) {
            deeperSequel = item;
          }
        }
      }
      nextSequel = deeperSequel;
    }
  }

  // Sort: sequels/seasons first, then movies, then specials/OVAs
  const orderWeight = (item: RelatedMediaItem) =>
    item.relationType === 'SEQUEL'
      ? 1
      : item.relationType === 'PREQUEL'
      ? 2
      : item.relationType === 'MOVIE'
      ? 3
      : 4;
  related.sort((a, b) => orderWeight(a) - orderWeight(b) || (a.year || 9999) - (b.year || 9999));

  return {
    id: m.id,
    idMal: m.idMal ?? null,
    format: String(m.format || 'TV'),
    title: m.title?.english || m.title?.romaji || params.title || '',
    banner: m.bannerImage || '',
    poster: m.coverImage?.extraLarge || m.coverImage?.large || '',
    year: m.seasonYear ?? null,
    episodes: m.episodes ?? null,
    synopsis: typeof m.description === 'string' ? m.description.replace(/<[^>]+>/g, '').trim() : '',
    relatedWorks: related,
  };
}

async function lookupTvMazeShow(
  queries: string[],
  excludeSet: Set<string> = new Set()
): Promise<any | null> {
  for (const q of queries.slice(0, 3)) {
    const results = await fetchJsonSafe(
      `https://api.tvmaze.com/search/shows?q=${encodeURIComponent(q)}`,
      4500
    );
    if (!Array.isArray(results) || results.length === 0) continue;
    for (const entry of results) {
      const show = entry?.show;
      if (!show?.id) continue;
      if (isExcludedCandidate(excludeSet, show.externals?.imdb, show.id, show.name)) {
        continue;
      }
      const fullShow = await fetchJsonSafe(
        `https://api.tvmaze.com/shows/${show.id}?embed=episodes`,
        4500
      );
      if (fullShow) return fullShow;
    }
  }
  return null;
}

async function lookupItunesMovie(
  query: string,
  country: 'us' | 'eg' | 'sa' = 'us',
  excludeSet: Set<string> = new Set()
): Promise<{
  title: string;
  posterUrl: string;
  synopsis: string;
  year: number | null;
  genre: string;
  durationSeconds: number;
} | null> {
  const data = await fetchJsonSafe(
    `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&media=movie&entity=movie&country=${country}&limit=8`,
    4500
  );
  const results: any[] = data?.results ?? [];
  const item = results.find(
    (r) => r?.trackName && !isExcludedCandidate(excludeSet, r.trackId, r.trackName)
  );
  if (!item) return null;
  const artwork =
    typeof item.artworkUrl100 === 'string'
      ? item.artworkUrl100.replace('100x100bb', '600x900bb')
      : '';
  return {
    title: item.trackName || query,
    posterUrl: artwork,
    synopsis: item.longDescription || item.shortDescription || '',
    year: item.releaseDate ? parseInt(String(item.releaseDate).slice(0, 4), 10) : null,
    genre: item.primaryGenreName || '',
    durationSeconds: item.trackTimeMillis ? Math.round(item.trackTimeMillis / 1000) : 6600,
  };
}

/**
 * Sandboxed preview environments block third-party iframe players ("Playback blocked").
 * NYXO exclusively extracts & serves server-verified direct streams (HLS/MP4) through first-party HTML5 <video>.
 */
export function buildVerifiedEmbedServers(
  _imdbId: string,
  _mediaType: MediaType,
  _seasonNumber: number,
  _episodeNumber: number,
  _subtitleLabel: string,
  _tmdbId = '',
  _isArabicOrigin = false
): WebSourceLink[] {
  return [];
}

function normalizeArabicText(raw: string): string {
  return raw
    .replace(/[\u0640\u064B-\u065F\u0670]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function stripArabicDiacriticsAndHamzaKeepTa(raw: string): string {
  return raw
    .replace(/[\u0640\u064B-\u065F\u0670]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/\s+/g, ' ')
    .trim();
}

function buildMySeedSearchVariants(title: string, mediaType: MediaType, seasonNumber = 1): string[] {
  const cleaned = title
    .replace(/\s*\(\d{4}\)\s*/g, ' ')
    .replace(/\b(?:مسلسل|فيلم|فلم|كرتون)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return [];

  const noHamza = stripArabicDiacriticsAndHamzaKeepTa(cleaned);
  const trailingTaToHa = noHamza.replace(/ة(\s|$)/g, 'ه$1').trim();
  const trailingHaToTa = noHamza.replace(/ه(\s|$)/g, 'ة$1').trim();
  const joinedPrefixNums = noHamza
    .replace(/\b([بوكلف])\s+(\d+)\b/g, '$1$2')
    .trim();
  const withoutLeadingParticle = noHamza.replace(/^(?:ب|و)\s+(?=\d+)/, '').trim();

  // Strip subtitle after colon/dash (e.g. "هيبتا: المحاضرة الاخيرة" -> "هيبتا")
  const colonBase = noHamza.split(/[:\-–—]/)[0]?.trim() || '';

  // Base title with trailing part/season markers stripped (e.g. "اشغال شقة جدا" -> "اشغال شقة", "الكبير اوي 8" -> "الكبير اوي")
  const baseStripped = noHamza
    .replace(/\s+(?:جدا|الموسم\s*\S+|الجزء\s*\S+|[2-9]|1\d)$/g, '')
    .trim();

  const rawList: string[] = [];
  if (mediaType !== 'movie' && seasonNumber > 1) {
    rawList.push(noHamza, `${noHamza} ${seasonNumber}`, baseStripped);
  } else {
    rawList.push(noHamza);
  }
  rawList.push(
    cleaned,
    colonBase,
    trailingHaToTa,
    trailingTaToHa,
    joinedPrefixNums,
    withoutLeadingParticle,
    baseStripped,
    baseStripped.replace(/ه(\s|$)/g, 'ة$1').trim()
  );

  // Common phonetic Arabic spelling fallbacks
  if (/الحلنجي/.test(noHamza)) {
    rawList.push(noHamza.replace(/الحلنجي/g, 'الحلانجي'));
  }
  if (/تاش\s*ما\s*تاش/.test(noHamza)) {
    rawList.push(noHamza.replace(/تاش\s*ما\s*تاش/g, 'طاش ما طاش'));
  } else if (/طاش\s*ما\s*طاش/.test(noHamza)) {
    rawList.push(noHamza.replace(/طاش\s*ما\s*طاش/g, 'تاش ما تاش'));
  }

  return Array.from(new Set(rawList.map((s) => s.trim()).filter((s) => s.length >= 2)));
}

const ARABIC_ORDINALS: Record<number, string[]> = {
  1: ['الاولي', 'الاولى', 'الاول'],
  2: ['الثانيه', 'التانيه', 'الثاني'],
  3: ['الثالثه', 'التالته', 'الثالث'],
  4: ['الرابعه', 'الرابع'],
  5: ['الخامسه', 'الخامس'],
  6: ['السادسه', 'السادس'],
  7: ['السابعه', 'السابع'],
  8: ['الثامنه', 'التامنه', 'الثامن'],
  9: ['التاسعه', 'التاسع'],
  10: ['العاشره', 'العاشر'],
  11: ['الحاديه عشر', 'الحاديه عشره'],
  12: ['الثانيه عشر', 'الثانيه عشره'],
  13: ['الثالثه عشر', 'الثالثه عشره'],
  14: ['الرابعه عشر', 'الرابعه عشره'],
  15: ['الخامسه عشر', 'الخامسه عشره'],
  16: ['السادسه عشر', 'السادسه عشره'],
  17: ['السابعه عشر', 'السابعه عشره'],
  18: ['الثامنه عشر', 'الثامنه عشره'],
  19: ['التاسعه عشر', 'التاسعه عشره'],
  20: ['العشرون', 'العشرين'],
  21: ['الحاديه والعشرون', 'الحاديه والعشرين'],
  22: ['الثانيه والعشرون', 'الثانيه والعشرين'],
  23: ['الثالثه والعشرون', 'الثالثه والعشرين'],
  24: ['الرابعه والعشرون', 'الرابعه والعشرين'],
  25: ['الخامسه والعشرون', 'الخامسه والعشرين'],
  26: ['السادسه والعشرون', 'السادسه والعشرين'],
  27: ['السابعه والعشرون', 'السابعه والعشرين'],
  28: ['الثامنه والعشرون', 'الثامنه والعشرين'],
  29: ['التاسعه والعشرون', 'التاسعه والعشرين'],
  30: ['الثلاثون', 'التلاتون', 'الثلاثين'],
};

const ARABIC_ORDINAL_TO_NUM: Record<string, number> = {
  الاول: 1, الاولي: 1, الاولى: 1,
  الثاني: 2, الثانيه: 2, التاني: 2, التانيه: 2, جدا: 2,
  الثالث: 3, الثالثه: 3, التالت: 3,
  الرابع: 4, الرابعه: 4,
  الخامس: 5, الخامسه: 5,
  السادس: 6, السادسه: 6,
  السابع: 7, السابعه: 7,
  الثامن: 8, الثامنه: 8, التامن: 8,
  التاسع: 9, التاسعه: 9,
  العاشر: 10, العاشره: 10,
  'الحادي عشر': 11, 'الحاديه عشر': 11,
  'الثاني عشر': 12, 'الثانيه عشر': 12,
  'الثالث عشر': 13, 'الثالثه عشر': 13,
};

function matchesEpisodeNumber(normTitle: string, epNum: number): boolean {
  // Check explicit episode markers first so "العتاولة 2 الحلقة 5" never false-matches ep 2
  const explicitEpMatch = normTitle.match(/(?:الحلقه|حلقه|episode|ep)\s*0?(\d{1,3})\b/);
  if (explicitEpMatch) {
    return parseInt(explicitEpMatch[1], 10) === epNum;
  }
  const sxeMatch = normTitle.match(/\bs\d{1,2}\s*e(?:p)?\s*0?(\d{1,3})\b/);
  if (sxeMatch) {
    return parseInt(sxeMatch[1], 10) === epNum;
  }

  const withoutYearsAndParts = normTitle
    .replace(/\b(?:19\d{2}|20\d{2})\b/g, ' ')
    .replace(/(?:الجزء|جزء|موسم|الموسم)\s*(?:\d+|\S+)/g, ' ');
  const exactDigitRe = new RegExp(`(^|\\D)0?${epNum}(\\D|$)`);
  if (exactDigitRe.test(withoutYearsAndParts)) return true;
  if (/\d+/.test(withoutYearsAndParts)) return false;
  const words = ARABIC_ORDINALS[epNum];
  if (
    words &&
    words.some((w) => new RegExp(`(?:^|\\s)${w}(?:\\s|$)`).test(withoutYearsAndParts))
  ) {
    return true;
  }
  return false;
}

const ARABIC_NOISE_WORDS = new Set([
  'مسلسل',
  'فيلم',
  'فلم',
  'انمي',
  'كرتون',
  'كارتون',
  'برنامج',
  'رمضان',
  'كامل',
  'كامله',
  'مترجم',
  'مترجمه',
  'مدبلج',
  'مدبلجه',
  'اون',
  'اونلاين',
  'لاين',
  'بجوده',
  'جوده',
  'عاليه',
  'مشاهده',
  'تحميل',
  'حلقات',
  'الحلقه',
  'حلقه',
  'الجزء',
  'جزء',
  'الموسم',
  'موسم',
  'الاول',
  'الاولي',
  'الثاني',
  'الثانيه',
  'الثالث',
  'الثالثه',
  'الرابع',
  'الرابعه',
  'الخامس',
  'الخامسه',
  'السادس',
  'السادسه',
  'السابع',
  'السابعه',
  'الثامن',
  'الثامنه',
  'التاسع',
  'التاسعه',
  'العاشر',
  'العاشره',
  'الاخيره',
  'والاخيره',
  'hd',
  'fhd',
  'uhd',
  '4k',
  'web',
  'dl',
  'بطوله',
  'الفنان',
  'النجم',
  'حصري',
  'حصريا',
  'نسخه',
  'اصليه',
]);

function stripArabicAlPrefix(token: string): string {
  return token.length >= 4 && token.startsWith('ال') ? token.slice(2) : token;
}

function tokenizeCoreArabicTitle(raw: string): string[] {
  const norm = normalizeArabicText(raw)
    .replace(/\b(?:19\d{2}|20\d{2})\b/g, ' ')
    .replace(/(?:الحلقه|حلقه)\s*\d+[\s\S]*/g, ' ')
    .replace(/(?:الجزء|جزء|الموسم|موسم)\s*(?:\d+|\S+)/g, ' ')
    // Separate glued letter-digit tokens like "ب100" -> "ب 100"
    .replace(/([\p{L}])(\d+)/gu, '$1 $2')
    .replace(/(\d+)([\p{L}])/gu, '$1 $2');

  return norm
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => {
      if (ARABIC_NOISE_WORDS.has(w)) return false;
      // Preserve significant multi-digit title numbers like 80, 100, 207 while ignoring 1-15 season indices
      if (/^\d+$/.test(w)) {
        const n = parseInt(w, 10);
        return n >= 20;
      }
      return w.length >= 2;
    });
}

function extractExplicitArabicPartNumber(raw: string): number | null {
  if (/\+\+/.test(raw)) return 3;
  if (/\+1\b/.test(raw)) return 2;

  const norm = normalizeArabicText(raw)
    .replace(/\b(?:19\d{2}|20\d{2})\b/g, ' ')
    .replace(/(?:الحلقه|حلقه)\s*\d+[\s\S]*/g, ' ');
  const explicitDigit = norm.match(/(?:الجزء|جزء|الموسم|موسم)\s*(\d+)\b/);
  if (explicitDigit) return parseInt(explicitDigit[1], 10);

  const explicitOrd = norm.match(
    /(?:الجزء|جزء|الموسم|موسم)\s+(الاول|الاولي|الثاني|الثانيه|التاني|الثالث|الثالثه|التالت|الرابع|الرابعه|الخامس|الخامسه|السادس|السادسه|السابع|السابعه|الثامن|الثامنه|التامن|التاسع|التاسعه|العاشر|العاشره)/
  );
  if (explicitOrd) {
    const mapped = ARABIC_ORDINAL_TO_NUM[explicitOrd[1]];
    if (mapped) return mapped;
  }

  const standaloneOrd = norm.match(
    /(?:^|\s)(الثاني|الثانيه|التاني|الثالث|الثالثه|التالت|الرابع|الخامس)(?:\s|$)/
  );
  if (standaloneOrd) {
    const mapped = ARABIC_ORDINAL_TO_NUM[standaloneOrd[1]];
    if (mapped) return mapped;
  }

  if (/\bجدا\b/.test(norm)) return 2;

  const standalonePart = norm.match(/\b([2-9]|1[0-5])\b/);
  if (standalonePart) return parseInt(standalonePart[1], 10);
  return null;
}

function isStrictArabicWorkMatch(
  queryTitle: string,
  candidateTitle: string,
  mediaType: MediaType,
  seasonNumber: number
): boolean {
  const normCand = normalizeArabicText(candidateTitle);
  if (!normCand) return false;
  if (/ملخص|اعلان|برومو|تريلر|رد فعل|كواليس|مقالب|شورتس|اغنيه|اغاني|تتر|برنامج|بودكاست|معكم/.test(normCand)) {
    return false;
  }
  if (mediaType === 'movie' && /(?:^|\s)(?:مسلسل|الحلقه|حلقه)(?:\s|$)/.test(normCand)) {
    return false;
  }
  if (mediaType !== 'movie' && /(?:^|\s)(?:فيلم|فلم)(?:\s|$)/.test(normCand) && !normCand.includes('مسلسل')) {
    return false;
  }

  const queryCore = tokenizeCoreArabicTitle(queryTitle);
  if (queryCore.length === 0) return false;

  const candTokensRaw = normCand
    .replace(/\b(?:19\d{2}|20\d{2})\b/g, ' ')
    .replace(/(?:الحلقه|حلقه)\s*\d+[\s\S]*/g, ' ')
    .replace(/([\p{L}])(\d+)/gu, '$1 $2')
    .replace(/(\d+)([\p{L}])/gu, '$1 $2')
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !ARABIC_NOISE_WORDS.has(w));
  const candStripped = candTokensRaw.map(stripArabicAlPrefix);

  for (const qt of queryCore) {
    const qStrip = stripArabicAlPrefix(qt);
    const matched = candTokensRaw.some((ct, idx) => ct === qt || candStripped[idx] === qStrip);
    if (!matched) return false;
  }

  // Filter out pure Latin tokens (e.g. Dailymotion bilingual titles like "بكار الحلقة الاولى | Bakar Episode 1")
  const extraCandWords = candStripped.filter((cs) => {
    if (/^\d+$/.test(cs)) return false;
    if (/^[a-z0-9]+$/i.test(cs)) return false;
    if (seasonNumber >= 2 && cs === 'جدا') return false;
    return !queryCore.some((q) => stripArabicAlPrefix(q) === cs);
  });
  if (queryCore.length === 1 && extraCandWords.length > 3) return false;
  if (extraCandWords.length > Math.max(3, queryCore.length + 2)) return false;

  // Sequel / season alignment check
  const queryPart = extractExplicitArabicPartNumber(queryTitle);
  const candPart = extractExplicitArabicPartNumber(candidateTitle);
  if (mediaType === 'movie') {
    if (queryPart && candPart && queryPart !== candPart) return false;
    if (!queryPart && candPart && candPart > 1) return false;
  } else {
    const expectedPart = queryPart || seasonNumber;
    if (expectedPart === 1 && candPart && candPart > 1) return false;
    if (expectedPart > 1 && candPart && candPart !== expectedPart) return false;
  }

  return true;
}

export { buildMySeedSearchVariants, isStrictArabicWorkMatch };

function decodeBase64UrlToBuffer(s: string): Buffer {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4);
  return Buffer.from(b64, 'base64');
}

function decryptBysePlaybackPayload(pb: {
  iv?: string;
  payload?: string;
  key_parts?: string[];
  version?: string | number;
}): { sources?: Array<{ label?: string; height?: number; url?: string }> } | null {
  try {
    if (!pb || !Array.isArray(pb.key_parts) || pb.key_parts.length === 0 || !pb.iv || !pb.payload) {
      return null;
    }
    const parts = pb.key_parts;
    const v = parseInt(String(pb.version || '').trim(), 10);
    let selected = parts;
    if (Number.isInteger(v) && v >= 1 && v <= 20) {
      const a = v;
      const b = 31 - v;
      if (a >= 1 && b >= 1 && a <= parts.length && b <= parts.length) {
        selected = [parts[a - 1], parts[b - 1]];
      }
    }
    const key = Buffer.concat(selected.map(decodeBase64UrlToBuffer));
    const iv = decodeBase64UrlToBuffer(pb.iv);
    const full = decodeBase64UrlToBuffer(pb.payload);
    if (full.length <= 16) return null;
    const tag = full.subarray(full.length - 16);
    const enc = full.subarray(0, full.length - 16);
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
    return JSON.parse(plain);
  } catch {
    return null;
  }
}

interface MySeedSeasonIndex {
  seasonNumber: number;
  title: string;
  url: string;
  episodes: Array<{ episodeNumber: number; url: string; title: string }>;
}

interface MySeedArabicCatalogMatch {
  title: string;
  mediaType: MediaType;
  year: number | null;
  posterUrl: string;
  synopsis: string;
  genres: string[];
  seasons: MySeedSeasonIndex[];
}

function parseMySeedSeasonNumber(label: string, url: string, fallbackIdx: number): number {
  const norm = normalizeArabicText(`${label} ${decodeURI(url).replace(/-/g, ' ')}`);
  const dMatch = norm.match(/(?:الموسم|موسم|الجزء|جزء)\s*(\d{1,2})\b/);
  if (dMatch) return parseInt(dMatch[1], 10);
  for (const [word, num] of Object.entries(ARABIC_ORDINAL_TO_NUM)) {
    if (new RegExp(`(?:^|\\s)${word}(?:\\s|$)`).test(norm)) return num;
  }
  const trail = norm.match(/\b([2-9]|1[0-5])\b/);
  if (trail) return parseInt(trail[1], 10);
  return fallbackIdx;
}

function parseMySeedEpisodesListFromHtml(html: string): Array<{ episodeNumber: number; url: string; title: string }> {
  const ulStart = html.indexOf('class="episodes__list');
  if (ulStart < 0) return [];
  const ulEnd = html.indexOf('</ul>', ulStart);
  const block = ulEnd > ulStart ? html.slice(ulStart, ulEnd) : html.slice(ulStart, ulStart + 25000);
  const items: Array<{ episodeNumber: number; url: string; title: string }> = [];
  const seen = new Set<number>();

  for (const m of block.matchAll(/<a[^>]+href="(https:\/\/[^"']+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
    const rawHref = m[1].trim();
    if (!/myseed|arabseed/i.test(rawHref)) continue;
    let decodedHref = rawHref;
    try {
      decodedHref = decodeURI(rawHref);
    } catch {
      // keep rawHref
    }
    const anchorInner = m[2] || '';
    const titleAttr = m[0].match(/title="([^"]+)"/i)?.[1] || anchorInner.replace(/<[^>]+>/g, ' ');
    const cleanText = decodeHtmlEntities(titleAttr).replace(/\s+/g, ' ').trim();
    const combinedNorm = normalizeArabicText(`${cleanText} ${decodedHref.replace(/-/g, ' ')}`);
    const epMatch = combinedNorm.match(/(?:الحلقه|حلقه|ep(?:isode)?)\s*0?(\d{1,3})\b/);
    let epNum = epMatch ? parseInt(epMatch[1], 10) : 0;
    if (!epNum) {
      for (const [k, v] of Object.entries(ARABIC_ORDINALS)) {
        if (v.some((w) => combinedNorm.includes(w))) {
          epNum = parseInt(k, 10);
          break;
        }
      }
    }
    if (epNum > 0 && !seen.has(epNum)) {
      seen.add(epNum);
      items.push({
        episodeNumber: epNum,
        url: encodeURI(decodedHref),
        title: `الحلقة ${epNum}`,
      });
    }
  }
  return items.sort((a, b) => a.episodeNumber - b.episodeNumber);
}

function parseMySeedSeasonEntriesFromHtml(html: string): Array<{ seasonNumber: number; title: string; url: string }> {
  const entries: Array<{ seasonNumber: number; title: string; url: string }> = [];
  const seenUrls = new Set<string>();

  const slStart = html.indexOf('id="seasons__list"');
  if (slStart >= 0) {
    const slEnd = html.indexOf('</ul>', slStart);
    const slBlock = slEnd > slStart ? html.slice(slStart, slEnd) : '';
    let idx = 1;
    for (const m of slBlock.matchAll(/data-url="([^"]+)"[\s\S]*?<span>([^<]+)<\/span>/gi)) {
      let decoded = m[1].trim();
      try {
        decoded = decodeURI(decoded);
      } catch {
        // ignore
      }
      const url = encodeURI(decoded);
      if (url && !seenUrls.has(url)) {
        seenUrls.add(url);
        const label = decodeHtmlEntities(m[2] || `الموسم ${idx}`);
        entries.push({
          seasonNumber: parseMySeedSeasonNumber(label, decoded, idx),
          title: label,
          url,
        });
        idx++;
      }
    }
  }

  if (entries.length === 0) {
    const swBlock = html.match(/seasons__list__btns[\s\S]*?<\/div>/)?.[0] || '';
    let idx = 1;
    for (const m of swBlock.matchAll(/href="(https:\/\/[^"']+?\/selary\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
      if (!/myseed|arabseed/i.test(m[1])) continue;
      let decoded = m[1].trim();
      try {
        decoded = decodeURI(decoded);
      } catch {
        // ignore
      }
      const url = encodeURI(decoded);
      if (url && !seenUrls.has(url)) {
        seenUrls.add(url);
        const label = decodeHtmlEntities(m[2].replace(/<[^>]+>/g, ' '));
        entries.push({
          seasonNumber: parseMySeedSeasonNumber(label, decoded, idx),
          title: label,
          url,
        });
        idx++;
      }
    }
  }

  return entries.sort((a, b) => a.seasonNumber - b.seasonNumber);
}

function extractMySeedPageMetadata(html: string): {
  posterUrl: string;
  year: number | null;
  synopsis: string;
  genres: string[];
} {
  const posterMatch = html.match(
    /<img[^>]+(?:data-src|src)="(https:\/\/[^"']+\/wp-content\/uploads\/(?:20\d{2}|19\d{2})\/[^"]+\.(?:webp|jpg|jpeg|png))"/i
  );
  const posterUrl = posterMatch && !/logo/i.test(posterMatch[1]) ? posterMatch[1] : '';
  const yearMatch = html.match(/\/release-year\/(19\d{2}|20\d{2})\//);
  const year = yearMatch ? parseInt(yearMatch[1], 10) : null;
  const storyMatch =
    html.match(/class="[^"]*story__txt[^"]*"[^>]*>([\s\S]*?)<\/div>/i)?.[1] ||
    html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
    '';
  const synopsis = decodeHtmlEntities(storyMatch.replace(/<[^>]+>/g, ' '))
    .replace(/^(?:قصة المسلسل|قصة الفيلم|مشاهدة)\s*:?\s*/i, '')
    .slice(0, 500);
  const genres = Array.from(
    new Set(
      Array.from(html.matchAll(/\/genre\/[^/"]+\/"[^>]*>([^<]+)<\/a>/gi))
        .map((m) => decodeHtmlEntities(m[1]).trim())
        .filter((g) => g && g.length <= 24)
    )
  ).slice(0, 4);

  return { posterUrl, year, synopsis, genres };
}

async function fetchMySeedFullSeasonEpisodes(
  seasonUrl: string,
  headers: Record<string, string>
): Promise<{ html: string; episodes: Array<{ episodeNumber: number; url: string; title: string }> }> {
  const html = await fetchTextWithRetry(seasonUrl, headers, 6000);
  if (!html) return { html: '', episodes: [] };
  let episodes = parseMySeedEpisodesListFromHtml(html);

  // If pagination (/page/2/) exists for shows > 30 episodes on 1 season, fetch page 2 too
  if (episodes.length >= 28 && /\/page\/2\//i.test(html)) {
    const page2Url = `${seasonUrl.replace(/\/+$/, '')}/page/2/`;
    const html2 = await fetchTextWithRetry(page2Url, headers, 5000);
    if (html2) {
      const eps2 = parseMySeedEpisodesListFromHtml(html2);
      const seen = new Set(episodes.map((e) => e.episodeNumber));
      for (const e of eps2) {
        if (!seen.has(e.episodeNumber)) {
          seen.add(e.episodeNumber);
          episodes.push(e);
        }
      }
      episodes.sort((a, b) => a.episodeNumber - b.episodeNumber);
    }
  }
  return { html, episodes };
}

let cachedMySeedOrigin = { origin: 'https://m.myseed.tv', expiresAt: 0 };

async function getLiveMySeedOrigin(forceRefresh = false): Promise<string> {
  if (!forceRefresh && cachedMySeedOrigin.expiresAt > Date.now()) {
    return cachedMySeedOrigin.origin;
  }
  const UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36';
  for (const probe of ['https://m.myseed.tv/', 'https://a.asd.homes/', 'https://arabseed.show/']) {
    try {
      const res = await fetch(probe, {
        signal: AbortSignal.timeout(4000),
        headers: { 'User-Agent': UA },
      });
      if (res.ok) {
        const html = await res.text();
        if (/myseed|arabseed/i.test(html) && res.url) {
          const liveOrigin = new URL(res.url).origin;
          cachedMySeedOrigin = { origin: liveOrigin, expiresAt: Date.now() + 30 * 60_000 };
          return liveOrigin;
        }
      }
    } catch {
      // try next mirror
    }
  }
  cachedMySeedOrigin = { origin: 'https://m.myseed.tv', expiresAt: Date.now() + 10 * 60_000 };
  return cachedMySeedOrigin.origin;
}

function buildDirectMySeedSlugCandidates(
  origin: string,
  terms: string[],
  preferType: MediaType,
  typeExplicit: boolean
): Array<{ url: string; mode: 'series' | 'movies' }> {
  const out: Array<{ url: string; mode: 'series' | 'movies' }> = [];
  const seen = new Set<string>();
  const tryModes: Array<'series' | 'movies'> = typeExplicit
    ? preferType === 'movie'
      ? ['movies']
      : ['series']
    : ['series', 'movies'];

  for (const raw of terms.slice(0, 3)) {
    const clean = raw
      .replace(/\b(?:مسلسل|فيلم|فلم|كرتون)\b/gi, ' ')
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .replace(/\s+/g, '-')
      .replace(/^-|-$/g, '')
      .trim();
    if (!clean) continue;
    const noHamzaClean = stripArabicDiacriticsAndHamzaKeepTa(clean.replace(/-/g, ' ')).replace(/\s+/g, '-');
    for (const slug of Array.from(new Set([clean, noHamzaClean]))) {
      for (const m of tryModes) {
        const path = m === 'series' ? `/selary/${encodeURIComponent(`مسلسل-${slug}`)}/` : `/${encodeURIComponent(`فيلم-${slug}`)}/`;
        const full = `${origin}${path}`;
        if (!seen.has(full)) {
          seen.add(full);
          out.push({ url: full, mode: m });
        }
      }
    }
  }
  return out;
}

async function lookupMySeedArabicCatalog(params: {
  queries: string[];
  preferType: MediaType;
  typeExplicit: boolean;
  excludeSet?: Set<string>;
  fetchAllSeasonCounts?: boolean;
}): Promise<MySeedArabicCatalogMatch | null> {
  const { queries, preferType, typeExplicit, excludeSet = new Set(), fetchAllSeasonCounts = false } = params;
  const origin = await getLiveMySeedOrigin();
  const UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36';
  const headers = { 'User-Agent': UA, Referer: `${origin}/` };

  const searchTerms = Array.from(
    new Set(queries.flatMap((q) => buildMySeedSearchVariants(q, preferType, 1)))
  ).slice(0, 6);
  if (searchTerms.length === 0) return null;

  const modes: Array<'series' | 'movies' | 'episodes'> = typeExplicit
    ? preferType === 'movie'
      ? ['movies']
      : ['series', 'episodes']
    : ['series', 'movies', 'episodes'];

  let bestHit = null as {
    url: string;
    title: string;
    mode: 'series' | 'movies' | 'episodes';
    score: number;
  } | null;

  const cleanPrimary = queries[0]
    .replace(/\b(?:مسلسل|فيلم|فلم|كرتون)\b/gi, '')
    .trim() || queries[0];
  const queryPart = extractExplicitArabicPartNumber(cleanPrimary);

  // Parallelize primary search variants & modes instead of sequential round-trips
  const primarySearchBatches = await Promise.all(
    searchTerms.slice(0, 3).flatMap((term) =>
      modes.slice(0, 2).map(async (mode) => {
        const html = await fetchTextWithRetry(
          `${origin}/find/?word=${encodeURIComponent(term)}&type=${mode}`,
          headers,
          4500
        );
        return { mode, html: html || '' };
      })
    )
  );

  for (const { mode, html } of primarySearchBatches) {
    if (!html) continue;
    for (const m of html.matchAll(/<a\b([^>]+?)>/gi)) {
      const attrs = m[1] || '';
      const hrefMatch = attrs.match(/\bhref=(["'])(.*?)\1/i)?.[2]?.trim() || '';
      const titleAttrMatch = attrs.match(/\btitle=(["'])(.*?)\1/i)?.[2]?.trim() || '';
      if (!hrefMatch || !titleAttrMatch) continue;
      let rawUrl = '';
      try {
        const parsedUrl = new URL(hrefMatch, origin);
        const originHost = new URL(origin).hostname;
        if (!/myseed|arabseed|asd\./i.test(parsedUrl.hostname) && parsedUrl.hostname !== originHost) {
          continue;
        }
        rawUrl = parsedUrl.toString();
      } catch {
        continue;
      }
      const cardTitle = decodeHtmlEntities(titleAttrMatch).trim();
      if (!rawUrl || !cardTitle || /\/category\/|\/tag\/|\/find\/|\/page\//i.test(rawUrl)) continue;
      if (isExcludedCandidate(excludeSet, cardTitle, rawUrl)) continue;
      if (/بودكاست|معكم|برنامج|اغنية/.test(cardTitle)) continue;

      const cardIsMovie = mode === 'movies' || /^فيلم\b/i.test(cardTitle);
      const cardCleanTitle = cardTitle
        .replace(/^(?:مسلسل|فيلم|فلم)\s+/i, '')
        .replace(/\s+\d{4}(?:\s+اونلاين)?$/i, '')
        .trim();

      const overlap = computeArabicTitleOverlap(cleanPrimary, cardCleanTitle);
      if (overlap.ratio < 0.6) continue;
      if (typeExplicit) {
        if (preferType === 'movie' && !cardIsMovie) continue;
        if (preferType !== 'movie' && cardIsMovie) continue;
      }

      const candPart = extractExplicitArabicPartNumber(cardCleanTitle);
      // Strict sequel enforcement so "ولاد رزق 3" NEVER returns "ولاد رزق 2"!
      if (queryPart && candPart && queryPart !== candPart) {
        continue;
      }

      let score = overlap.exact ? 110 : Math.round(overlap.ratio * 75);
      score -= overlap.extraTokens * 10;
      if (mode === 'series' && /\/selary\//i.test(rawUrl)) score += 20;
      if (!typeExplicit && !cardIsMovie) score += 6;
      if (queryPart && candPart === queryPart) score += 55;
      else if (queryPart && !candPart) score -= 40;
      else if (!queryPart && candPart && candPart > 1) score -= 45;

      if (!bestHit || score > bestHit.score) {
        bestHit = { url: rawUrl, title: cardCleanTitle, mode, score };
      }
    }
  }

  // Fallback check on &type=episodes for shows without /selary/ card in search (e.g. ب100 وش)
  if (!bestHit && (!typeExplicit || preferType !== 'movie')) {
    const epFallbackPages = await Promise.all(
      searchTerms.slice(0, 2).map((term) =>
        fetchTextWithRetry(
          `${origin}/find/?word=${encodeURIComponent(term)}&type=episodes`,
          headers,
          4500
        )
      )
    );
    for (const html of epFallbackPages) {
      if (!html) continue;
      for (const m of html.matchAll(/<a\b([^>]+?)>/gi)) {
        const attrs = m[1] || '';
        const hrefMatch = attrs.match(/\bhref=(["'])(.*?)\1/i)?.[2]?.trim() || '';
        const titleAttrMatch = attrs.match(/\btitle=(["'])(.*?)\1/i)?.[2]?.trim() || '';
        if (!hrefMatch || !titleAttrMatch) continue;
        let rawUrl = '';
        try {
          const parsedUrl = new URL(hrefMatch, origin);
          const originHost = new URL(origin).hostname;
          if (!/myseed|arabseed|asd\./i.test(parsedUrl.hostname) && parsedUrl.hostname !== originHost) {
            continue;
          }
          rawUrl = parsedUrl.toString();
        } catch {
          continue;
        }
        const cardTitle = decodeHtmlEntities(titleAttrMatch).trim();
        if (!cardTitle || /بودكاست|معكم|برنامج|اغنية/.test(cardTitle)) continue;
        const strippedTitle = cardTitle
          .replace(/^(?:مسلسل|فيلم|فلم)\s+/i, '')
          .replace(/\s*(?:الحلقة|حلقة)\s*\d+[\s\S]*/i, '')
          .trim();
        if (isExcludedCandidate(excludeSet, strippedTitle, cardTitle)) continue;
        const overlap = computeArabicTitleOverlap(cleanPrimary, strippedTitle);
        if (overlap.ratio < 0.75) continue;
        const epHtml = await fetchTextWithRetry(rawUrl, headers, 4500);
        const selaryMatch = epHtml?.match(/href="(https?:\/\/[^"]+?\/selary\/[^"]+)"/i)?.[1];
        bestHit = {
          url: selaryMatch || rawUrl,
          title: strippedTitle,
          mode: 'series',
          score: 85,
        };
        break;
      }
      if (bestHit) break;
    }
  }

  // Direct slug probe fallback (rescues short-word Arabic titles like "إش إش" where WordPress /find/ drops 2-letter words!)
  if (!bestHit) {
    const slugCands = buildDirectMySeedSlugCandidates(origin, [cleanPrimary, ...searchTerms], preferType, typeExplicit);
    const slugResults = await Promise.all(
      slugCands.slice(0, 6).map(async (cand) => {
        const page = await fetchTextWithRetry(cand.url, headers, 4200);
        if (!page || !/episodes__list|watch__btn|single__info|story__txt/i.test(page)) return null;
        const pageTitle = decodeHtmlEntities(
          page.match(/<title>([^|<]+)/i)?.[1] || ''
        )
          .replace(/^(?:مسلسل|فيلم|فلم)\s+/i, '')
          .trim();
        return { url: cand.url, title: pageTitle || cleanPrimary, mode: cand.mode, score: 92 };
      })
    );
    const firstSlug = slugResults.find(Boolean);
    if (firstSlug) {
      bestHit = firstSlug;
    }
  }

  if (!bestHit) return null;

  const isMovieHit = bestHit.mode === 'movies' || (/^فيلم/i.test(decodeURI(bestHit.url)) && !/\/selary\//i.test(bestHit.url));
  const { html: pageHtml, episodes: firstPageEps } = await fetchMySeedFullSeasonEpisodes(bestHit.url, headers);
  if (!pageHtml) return null;

  const meta = extractMySeedPageMetadata(pageHtml);
  const detectedType: MediaType = isMovieHit
    ? 'movie'
    : /كرتون|كارتون|بكار/.test(`${bestHit.title} ${meta.genres.join(' ')}`)
    ? 'cartoon'
    : 'series';

  if (isMovieHit) {
    return {
      title: bestHit.title,
      mediaType: 'movie',
      year: meta.year,
      posterUrl: meta.posterUrl,
      synopsis: meta.synopsis,
      genres: meta.genres,
      seasons: [
        {
          seasonNumber: 1,
          title: 'الفيلم الكامل',
          url: bestHit.url,
          episodes: [{ episodeNumber: 1, url: bestHit.url, title: bestHit.title }],
        },
      ],
    };
  }

  const seasonEntries = parseMySeedSeasonEntriesFromHtml(pageHtml);
  if (seasonEntries.length <= 1) {
    return {
      title: bestHit.title,
      mediaType: detectedType,
      year: meta.year,
      posterUrl: meta.posterUrl,
      synopsis: meta.synopsis,
      genres: meta.genres,
      seasons: [
        {
          seasonNumber: 1,
          title: 'الموسم 1',
          url: bestHit.url,
          episodes: firstPageEps,
        },
      ],
    };
  }

  const currentNormUrl = decodeURI(bestHit.url).replace(/\/+$/, '');
  const limitToFetch = fetchAllSeasonCounts ? seasonEntries.length : 1;
  const seasons: MySeedSeasonIndex[] = [];

  for (let i = 0; i < seasonEntries.length; i++) {
    const s = seasonEntries[i];
    const sNormUrl = decodeURI(s.url).replace(/\/+$/, '');
    if (sNormUrl === currentNormUrl && firstPageEps.length > 0) {
      seasons.push({
        seasonNumber: s.seasonNumber,
        title: `الموسم ${s.seasonNumber}`,
        url: s.url,
        episodes: firstPageEps,
      });
    } else if (i < limitToFetch || (fetchAllSeasonCounts && i < 12)) {
      const fetched = await fetchMySeedFullSeasonEpisodes(s.url, headers);
      seasons.push({
        seasonNumber: s.seasonNumber,
        title: `الموسم ${s.seasonNumber}`,
        url: s.url,
        episodes: fetched.episodes,
      });
    } else {
      seasons.push({
        seasonNumber: s.seasonNumber,
        title: `الموسم ${s.seasonNumber}`,
        url: s.url,
        episodes: [],
      });
    }
  }

  return {
    title: bestHit.title,
    mediaType: detectedType,
    year: meta.year,
    posterUrl: meta.posterUrl,
    synopsis: meta.synopsis,
    genres: meta.genres,
    seasons: seasons.sort((a, b) => a.seasonNumber - b.seasonNumber),
  };
}

async function resolveMySeedTargetEpisodeUrl(
  searchVariants: string[],
  matchTitle: string,
  mediaType: MediaType,
  seasonNumber: number,
  episodeNumber: number,
  headers: Record<string, string>,
  origin = 'https://m.myseed.tv'
): Promise<string | null> {
  const originHost = (() => {
    try {
      return new URL(origin).hostname;
    } catch {
      return 'm.myseed.tv';
    }
  })();
  const extractMatchingAnchorCards = (htmlText: string): Array<{ title: string; url: string }> => {
    const out: Array<{ title: string; url: string }> = [];
    const seen = new Set<string>();
    for (const m of htmlText.matchAll(/<a\b([^>]+?)>/gi)) {
      const attrs = m[1] || '';
      const rawHref = attrs.match(/\bhref=(["'])(.*?)\1/i)?.[2]?.trim() || '';
      const rawTitle = attrs.match(/\btitle=(["'])(.*?)\1/i)?.[2]?.trim() || '';
      if (!rawHref || !rawTitle) continue;
      let absUrl = '';
      try {
        const parsed = new URL(rawHref, origin);
        if (!/myseed|arabseed|asd\./i.test(parsed.hostname) && parsed.hostname !== originHost) {
          continue;
        }
        absUrl = parsed.toString();
      } catch {
        continue;
      }
      if (!absUrl || seen.has(absUrl) || /\/category\/|\/tag\/|\/find\/|\/page\//i.test(absUrl)) {
        continue;
      }
      seen.add(absUrl);
      out.push({ title: decodeHtmlEntities(rawTitle).trim(), url: absUrl });
    }
    return out;
  };

  // 1. Direct /selary/ resolution for Arabic series/cartoons (concurrent search variants -> fast 3-5s resolution)
  if (mediaType !== 'movie') {
    const findPages = await Promise.all(
      searchVariants.slice(0, 3).map((q) =>
        fetchTextWithRetry(`${origin}/find/?word=${encodeURIComponent(q)}&type=series`, headers, 4500)
      )
    );
    const selaryCards: Array<{ title: string; url: string }> = [];
    const seenSelary = new Set<string>();
    for (const html of findPages) {
      if (!html) continue;
      for (const card of extractMatchingAnchorCards(html)) {
        if (seenSelary.has(card.url)) continue;
        if (
          isStrictArabicWorkMatch(matchTitle, card.title, mediaType, 1) ||
          isStrictArabicWorkMatch(matchTitle, card.title, mediaType, seasonNumber) ||
          computeArabicTitleOverlap(matchTitle, card.title.replace(/^مسلسل\s+/i, '')).ratio >= 0.85
        ) {
          seenSelary.add(card.url);
          selaryCards.push(card);
        }
      }
    }

    const selaryResolved = await Promise.all(
      selaryCards.slice(0, 3).map(async (card): Promise<string | null> => {
        const { html: selHtml, episodes } = await fetchMySeedFullSeasonEpisodes(card.url, headers);
        if (!selHtml) return null;

        const seasonEntries = parseMySeedSeasonEntriesFromHtml(selHtml);
        if (seasonEntries.length > 0 && seasonNumber > 0) {
          const targetSeason =
            seasonEntries.find((s) => s.seasonNumber === seasonNumber) ||
            (seasonEntries.length >= seasonNumber ? seasonEntries[seasonNumber - 1] : undefined);
          if (targetSeason) {
            const normTarget = decodeURI(targetSeason.url).replace(/\/+$/, '');
            const normCurrent = decodeURI(card.url).replace(/\/+$/, '');
            if (normTarget !== normCurrent) {
              const targetRes = await fetchMySeedFullSeasonEpisodes(targetSeason.url, headers);
              const epHit = targetRes.episodes.find((e) => e.episodeNumber === episodeNumber);
              if (epHit) return epHit.url;
            }
          }
        }

        const cardPart = extractExplicitArabicPartNumber(card.title);
        const queryPart = extractExplicitArabicPartNumber(matchTitle);
        const expectedPart = queryPart || seasonNumber;
        if (!cardPart || cardPart === expectedPart || seasonEntries.length === 0) {
          const epHit = episodes.find((e) => e.episodeNumber === episodeNumber);
          if (epHit) return epHit.url;
        }
        return null;
      })
    );
    const firstSelaryHit = selaryResolved.find(Boolean);
    if (firstSelaryHit) return firstSelaryHit;

    // 1b. Direct /selary/ slug fallback concurrently when /find/ misses short words (e.g. "إش إش")
    const slugCands = buildDirectMySeedSlugCandidates(origin, [matchTitle, ...searchVariants], mediaType, true);
    const slugResolved = await Promise.all(
      slugCands.slice(0, 4).map(async (cand): Promise<string | null> => {
        const { html: selHtml, episodes } = await fetchMySeedFullSeasonEpisodes(cand.url, headers);
        if (!selHtml || episodes.length === 0) return null;
        const seasonEntries = parseMySeedSeasonEntriesFromHtml(selHtml);
        if (seasonEntries.length > 0 && seasonNumber > 0) {
          const targetSeason = seasonEntries.find((s) => s.seasonNumber === seasonNumber);
          if (targetSeason && decodeURI(targetSeason.url).replace(/\/+$/, '') !== decodeURI(cand.url).replace(/\/+$/, '')) {
            const targetRes = await fetchMySeedFullSeasonEpisodes(targetSeason.url, headers);
            const epHit = targetRes.episodes.find((e) => e.episodeNumber === episodeNumber);
            if (epHit) return epHit.url;
          }
        }
        const epHit = episodes.find((e) => e.episodeNumber === episodeNumber);
        return epHit ? epHit.url : null;
      })
    );
    const firstSlugHit = slugResolved.find(Boolean);
    if (firstSlugHit) return firstSlugHit;
  }

  // 2. Direct Movie search (&type=movies) and Episode search (&type=episodes) fallback concurrently
  const fallbackModes = mediaType === 'movie' ? ['movies', ''] : ['episodes', ''];
  for (const mode of fallbackModes) {
    const modeHtmls = await Promise.all(
      searchVariants.slice(0, 3).map((q) => {
        const searchUrl = mode
          ? `${origin}/find/?word=${encodeURIComponent(q)}&type=${mode}`
          : `${origin}/find/?word=${encodeURIComponent(q)}`;
        return fetchTextWithRetry(searchUrl, headers, 4500);
      })
    );

    const strictCards: Array<{ title: string; url: string }> = [];
    const seenFallback = new Set<string>();
    for (const searchHtml of modeHtmls) {
      if (!searchHtml) continue;
      for (const c of extractMatchingAnchorCards(searchHtml)) {
        if (seenFallback.has(c.url)) continue;
        if (isStrictArabicWorkMatch(matchTitle, c.title, mediaType, seasonNumber)) {
          seenFallback.add(c.url);
          strictCards.push(c);
        }
      }
    }
    if (strictCards.length === 0) continue;

    if (mediaType === 'movie') {
      return strictCards[0].url;
    }

    const directEpHit = strictCards.find((c) =>
      matchesEpisodeNumber(normalizeArabicText(c.title), episodeNumber)
    );
    if (directEpHit) return directEpHit.url;

    // Inspect top matching episode page for fellow episode links OR parent /selary/ link
    const epHtml = await fetchTextWithRetry(strictCards[0].url, headers, 4500);
    if (!epHtml) continue;

    const parentSelary = epHtml.match(/href="(https?:\/\/[^"]+?\/selary\/[^"]+)"/i)?.[1];
    if (parentSelary) {
      try {
        const pHost = new URL(parentSelary, origin).hostname;
        if (/myseed|arabseed|asd\./i.test(pHost) || pHost === originHost) {
          const selData = await fetchMySeedFullSeasonEpisodes(parentSelary, headers);
          const epHit = selData.episodes.find((e) => e.episodeNumber === episodeNumber);
          if (epHit) return epHit.url;
        }
      } catch {
        // ignore invalid parent selary url
      }
    }

    const epLinks = Array.from(epHtml.matchAll(/href="(https?:\/\/[^"]+?\/[^"]+)"/gi))
      .filter((m) => {
        try {
          const h = new URL(m[1]).hostname;
          return /myseed|arabseed|asd\./i.test(h) || h === originHost;
        } catch {
          return false;
        }
      })
      .map((m) => {
        try {
          return decodeURI(m[1]);
        } catch {
          return '';
        }
      })
      .filter(Boolean);
    const matchedEpHref = epLinks.find((href) => {
      if (/\/watch\/|\/download\/|\/selary\/|\/category\//i.test(href)) return false;
      const decodedNorm = normalizeArabicText(href);
      if (
        !/(?:الحلقه|حلقه)/.test(decodedNorm) ||
        !new RegExp(`(?:الحلقه|حلقه)\\s*0?${episodeNumber}(?:\\D|$)`).test(decodedNorm)
      ) {
        return false;
      }
      const slugTitle = href.replace(/^https?:\/\/[^/]+\//i, '').replace(/-/g, ' ');
      return isStrictArabicWorkMatch(matchTitle, slugTitle, mediaType, seasonNumber);
    });
    if (matchedEpHref) {
      return encodeURI(matchedEpHref);
    }
  }

  return null;
}

async function resolveOkRuDirectStreams(params: {
  embedUrl: string;
  subtitleLabel: string;
  expectedOrigLang: string;
  mediaType: MediaType;
}): Promise<Array<WebSourceLink & { resolutionScore?: number }>> {
  const { embedUrl, subtitleLabel, expectedOrigLang, mediaType } = params;
  const fullEmbed = embedUrl.startsWith('//') ? `https:${embedUrl}` : embedUrl;
  if (!/^https?:\/\/(?:www\.)?ok\.ru\/videoembed\/\d+/i.test(fullEmbed)) return [];

  const UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36';
  try {
    const t0 = Date.now();
    const res = await fetch(fullEmbed, {
      signal: AbortSignal.timeout(3800),
      headers: { 'User-Agent': UA, Referer: 'https://m.myseed.tv/' },
    });
    if (!res.ok) return [];
    const html = await res.text();
    if (/copyrightsRestricted|video_not_found/i.test(html)) return [];
    const optRaw = html.match(/data-options="([^"]+)"/)?.[1];
    if (!optRaw) return [];
    const optJson = JSON.parse(decodeHtmlEntities(optRaw));
    const metaRaw = optJson?.flashvars?.metadata;
    const meta = typeof metaRaw === 'string' ? JSON.parse(metaRaw) : metaRaw;
    if (!meta) return [];

    const out: Array<WebSourceLink & { resolutionScore?: number }> = [];

    // 1. Direct HLS manifest from okcdn.ru
    const hlsUrl = typeof meta.hlsManifestUrl === 'string' ? meta.hlsManifestUrl : '';
    if (hlsUrl && hlsUrl.startsWith('http')) {
      const verified = await verifyDirectM3u8Stream(
        { label: '720p', rawUrl: hlsUrl },
        'https://ok.ru/',
        expectedOrigLang,
        mediaType
      );
      if (verified) {
        out.push({
          title: `المصدر العربي · ${verified.qualityLabel}`,
          url: buildStreamProxyUrl('hls', verified.cleanUrl, 'https://ok.ru/'),
          sourceType: 'video',
          subtitleLabel,
          providerName: 'NYXO Arabic HLS',
          isBackup: false,
          supportsSubtitles: false,
          latencyMs: verified.latencyMs,
          resolutionScore: verified.resolutionScore,
        });
      }
    }

    // 2. Direct MP4 stream fallback (hd / sd) from okcdn.ru
    const videos: any[] = Array.isArray(meta.videos) ? meta.videos : [];
    const preferredMp4 =
      videos.find((v) => v?.name === 'full' && !v.disallowed && typeof v.url === 'string') ||
      videos.find((v) => v?.name === 'hd' && !v.disallowed && typeof v.url === 'string') ||
      videos.find((v) => v?.name === 'sd' && !v.disallowed && typeof v.url === 'string');
    if (preferredMp4?.url) {
      const mp4Res = await fetch(preferredMp4.url, {
        signal: AbortSignal.timeout(3800),
        headers: { 'User-Agent': UA, Accept: '*/*', Range: 'bytes=0-131071' },
      }).catch(() => null);
      if (mp4Res && (mp4Res.ok || mp4Res.status === 206)) {
        const h = preferredMp4.name === 'full' ? 1080 : preferredMp4.name === 'hd' ? 720 : 480;
        const qLabel = `${h}p`;
        out.push({
          title: `المصدر العربي · ${qLabel}`,
          url: buildStreamProxyUrl('mp4', preferredMp4.url, 'none'),
          sourceType: 'video',
          subtitleLabel,
          providerName: 'NYXO Arabic Direct',
          isBackup: out.length > 0,
          supportsSubtitles: false,
          latencyMs: Math.max(1, Date.now() - t0),
          resolutionScore: h,
        });
      }
    }

    return out;
  } catch {
    return [];
  }
}

interface UpstreamProbeTracker {
  respondedCount: number;
  hadUpstreamError: boolean;
  primaryArabicFailed?: boolean;
}

async function fetchMySeedArabicDirectStreams(params: {
  title: string;
  mediaType: MediaType;
  seasonNumber: number;
  episodeNumber: number;
  subtitleLabel: string;
  tracker?: UpstreamProbeTracker;
}): Promise<Array<WebSourceLink & { resolutionScore?: number }>> {
  const { title, mediaType, seasonNumber, episodeNumber, subtitleLabel, tracker } = params;
  const cleanTitle = title.replace(/\s*\(\d{4}\)\s*/g, '').trim();
  if (!cleanTitle) return [];

  let origin = 'https://m.myseed.tv';
  try {
    origin = await getLiveMySeedOrigin();
  } catch {
    if (tracker) {
      tracker.hadUpstreamError = true;
      tracker.primaryArabicFailed = true;
    }
    return [];
  }
  const UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36';
  const baseHeaders = {
    'User-Agent': UA,
    Referer: `${origin}/`,
  };

  const searchVariants = buildMySeedSearchVariants(cleanTitle, mediaType, seasonNumber);
  let targetPageUrl: string | null = null;
  try {
    // Quick reachability check so upstream timeout/block/5xx is distinguished from missing catalog match
    const probeHome = await fetch(`${origin}/`, {
      signal: AbortSignal.timeout(4500),
      headers: baseHeaders,
    }).catch(() => null);
    if (!probeHome || !probeHome.ok) {
      if (tracker) {
        tracker.hadUpstreamError = true;
        tracker.primaryArabicFailed = true;
      }
    } else {
      const probeHtml = await probeHome.text().catch(() => '');
      if (/cf-browser-verification|just a moment|attention required.*cloudflare/i.test(probeHtml)) {
        if (tracker) {
          tracker.hadUpstreamError = true;
          tracker.primaryArabicFailed = true;
        }
      } else if (tracker) {
        tracker.respondedCount++;
      }
    }

    targetPageUrl = await resolveMySeedTargetEpisodeUrl(
      searchVariants,
      cleanTitle,
      mediaType,
      seasonNumber,
      episodeNumber,
      baseHeaders,
      origin
    );
  } catch {
    if (tracker) {
      tracker.hadUpstreamError = true;
      tracker.primaryArabicFailed = true;
    }
    return [];
  }

  if (!targetPageUrl) return [];

  const watchUrl = `${targetPageUrl.replace(/\/+$/, '')}/watch/`;
  let cookies = '';
  let watchHtml = '';
  try {
    const watchRes = await fetch(watchUrl, {
      signal: AbortSignal.timeout(6500),
      headers: { 'User-Agent': UA, Referer: targetPageUrl },
    });
    if (!watchRes.ok) {
      if (tracker && (watchRes.status >= 500 || watchRes.status === 403 || watchRes.status === 429)) {
        tracker.hadUpstreamError = true;
        tracker.primaryArabicFailed = true;
      }
      return [];
    }
    if (tracker) tracker.respondedCount++;
    cookies = (watchRes.headers.getSetCookie?.() || [])
      .map((c) => c.split(';')[0])
      .filter(Boolean)
      .join('; ');
    watchHtml = await watchRes.text();
  } catch {
    if (tracker) {
      tracker.hadUpstreamError = true;
      tracker.primaryArabicFailed = true;
    }
    return [];
  }
  const csrf = watchHtml.match(/csrf__token['":\s]+['"]([^'"]+)['"]/)?.[1] || '';
  const postId = watchHtml.match(/psot_id['":\s]+['"]?(\d+)/)?.[1] || '';
  if (!csrf || !postId) return [];

  const ajaxHeaders: Record<string, string> = {
    'User-Agent': UA,
    Referer: watchUrl,
    Origin: origin,
    'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
    'X-Requested-With': 'XMLHttpRequest',
    ...(cookies ? { Cookie: cookies } : {}),
  };

  const results: Array<WebSourceLink & { resolutionScore?: number }> = [];
  const seenUrls = new Set<string>();

  const queryServerUrl = async (quality: string, serverIdx: string): Promise<string> => {
    try {
      const res = await fetch(`${origin}/get__watch__server/`, {
        method: 'POST',
        signal: AbortSignal.timeout(5000),
        headers: ajaxHeaders,
        body: new URLSearchParams({
          post_id: postId,
          quality,
          server: serverIdx,
          csrf_token: csrf,
        }).toString(),
      });
      if (!res.ok) return '';
      const j = await res.json().catch(() => null);
      const raw = typeof j?.server === 'string' ? j.server.trim() : '';
      if (!raw) return '';
      const idMatch = raw.match(/id=([^&]+)/i);
      if (idMatch) {
        return Buffer.from(decodeURIComponent(idMatch[1]), 'base64').toString('utf8').trim();
      }
      return raw;
    } catch {
      return '';
    }
  };

  // Query 1080p & 720p across server=0..6 cleanly (includes s5 for older ok.ru servers)
  let serverEntries: Array<{ quality: string; sIdx: string; url: string }> = await Promise.all(
    (['1080', '720'] as const).flatMap((quality) =>
      ['0', '1', '2', '3', '4', '5', '6'].map(async (sIdx) => ({
        quality,
        sIdx,
        url: await queryServerUrl(quality, sIdx),
      }))
    )
  );

  // If 1080/720 yielded no actionable extractors, try 480p as well
  const hasAnyExtractable = serverEntries.some(
    (e) =>
      e.url &&
      (/\/vids\.php\?/i.test(e.url) ||
        /byse/i.test(e.url) ||
        /ok\.ru\/videoembed/i.test(e.url) ||
        /dailymotion\.com\/embed\/video\//i.test(e.url))
  );
  if (!hasAnyExtractable) {
    const entries480 = await Promise.all(
      ['0', '1', '2', '3', '4', '5'].map(async (sIdx) => ({
        quality: '480',
        sIdx,
        url: await queryServerUrl('480', sIdx),
      }))
    );
    serverEntries = [...serverEntries, ...entries480];
  }

  const probeTasks: Array<Promise<void>> = [];

  for (const entry of serverEntries) {
    if (entry.url && /\/vids\.php\?/i.test(entry.url)) {
      probeTasks.push(
        (async () => {
          try {
            const t0 = Date.now();
            const vidsFull = entry.url.startsWith('http')
              ? entry.url
              : `${origin}${entry.url.startsWith('/') ? '' : '/'}${entry.url}`;
            const vidsHtml = await fetchTextWithRetry(
              vidsFull,
              { 'User-Agent': UA, Referer: watchUrl, ...(cookies ? { Cookie: cookies } : {}) },
              5500
            );
            const gwUrl = vidsHtml
              ?.match(/src="(https:\/\/[^"']+?\/player-gateway\.php[^"]+)"/i)?.[1]
              ?.replace(/&amp;/g, '&');
            if (!gwUrl) return;
            const gwOrigin = (() => {
              try {
                return `${new URL(gwUrl).origin}/`;
              } catch {
                return `${origin}/`;
              }
            })();
            const gwHtml = await fetchTextWithRetry(
              gwUrl,
              { 'User-Agent': UA, Referer: vidsFull },
              5500
            );
            const mp4Url = gwHtml?.match(/https?:\/\/[^\s"'<>]+\.mp4[^\s"'<>]*/i)?.[0];
            if (!mp4Url || seenUrls.has(mp4Url)) return;

            let usedRef = 'none';
            let mp4Res = await fetch(mp4Url, {
              signal: AbortSignal.timeout(5500),
              headers: { 'User-Agent': UA, Accept: '*/*', Range: 'bytes=0-262143' },
            }).catch(() => null);
            if (!mp4Res || (!mp4Res.ok && mp4Res.status !== 206)) {
              usedRef = gwOrigin;
              mp4Res = await fetch(mp4Url, {
                signal: AbortSignal.timeout(5500),
                headers: {
                  'User-Agent': UA,
                  Accept: '*/*',
                  Referer: usedRef,
                  Range: 'bytes=0-262143',
                },
              }).catch(() => null);
            }
            if (!mp4Res || (!mp4Res.ok && mp4Res.status !== 206) || !mp4Res.body) return;
            const reader = mp4Res.body.getReader();
            const chunks: Uint8Array[] = [];
            let totalBytes = 0;
            while (totalBytes < 262144) {
              const { value, done } = await reader.read();
              if (done || !value) break;
              chunks.push(value);
              totalBytes += value.length;
            }
            reader.cancel().catch(() => undefined);
            const buf = Buffer.concat(chunks);
            if (buf.length < 4096) return;
            const probe = probeBufferAudioAndVideo(buf);
            const h = probe.videoHeight || parseInt(entry.quality, 10);
            const qLabel = h >= 1080 ? '1080p' : h >= 720 ? '720p' : `${h}p`;
            seenUrls.add(mp4Url);
            results.push({
              title: `المصدر العربي · ${qLabel}`,
              url: buildStreamProxyUrl('mp4', mp4Url, usedRef),
              sourceType: 'video',
              subtitleLabel,
              providerName: 'NYXO Arabic Direct',
              isBackup: false,
              supportsSubtitles: false,
              latencyMs: Math.max(1, Date.now() - t0),
              resolutionScore: h,
            });
          } catch {
            // ignore single MP4 probe failure/timeout
          }
        })()
      );
    }
  }

  // Extract Byse HLS (using dynamic origin from returned URL, fallback to bysezejataos.com)
  const byseEntries: Array<{ code: string; origin: string }> = [];
  const seenByseCodes = new Set<string>();
  for (const e of serverEntries) {
    if (!e.url || !/byse/i.test(e.url)) continue;
    const code = e.url.match(/\/e\/([a-z0-9]+)/i)?.[1] || '';
    if (!code || seenByseCodes.has(code)) continue;
    seenByseCodes.add(code);
    let origin = 'https://bysezejataos.com';
    try {
      origin = new URL(e.url.startsWith('//') ? `https:${e.url}` : e.url).origin;
    } catch {
      // keep default origin
    }
    byseEntries.push({ code, origin });
  }

  for (const { code, origin } of byseEntries.slice(0, 2)) {
    probeTasks.push(
      (async () => {
        try {
          const metaRes = await fetch(`${origin}/api/videos/${code}`, {
            signal: AbortSignal.timeout(6000),
            headers: { 'User-Agent': UA, Referer: `${origin}/e/${code}` },
          });
          if (!metaRes.ok) return;
          const meta = await metaRes.json().catch(() => null);
          if (!meta?.playback) return;

          const bTitle = String(meta.title || '');
          const epTag = bTitle.match(/\bS(\d{1,2})\s*Ep?\s*(\d{1,3})\b/i);
          if (epTag && mediaType !== 'movie') {
            if (parseInt(epTag[2], 10) !== episodeNumber) return;
            if (parseInt(epTag[1], 10) !== seasonNumber) return;
          }

          const decrypted = decryptBysePlaybackPayload(meta.playback);
          const sources = (decrypted?.sources || [])
            .filter((s) => typeof s?.url === 'string' && s.url.startsWith('http'))
            .sort((a, b) => (Number(b.height) || 0) - (Number(a.height) || 0));

          for (const src of sources.slice(0, 2)) {
            const rawUrl = String(src.url);
            if (seenUrls.has(rawUrl)) continue;
            const verified = await verifyDirectM3u8Stream(
              { label: String(src.label || '1080p'), rawUrl },
              `${origin}/`,
              '',
              mediaType
            );
            if (!verified) continue;
            seenUrls.add(verified.cleanUrl);
            results.push({
              title: `المصدر العربي · ${verified.qualityLabel}`,
              url: buildStreamProxyUrl('hls', verified.cleanUrl, `${origin}/`),
              sourceType: 'video',
              subtitleLabel,
              providerName: 'NYXO Arabic HLS',
              isBackup: false,
              supportsSubtitles: false,
              latencyMs: verified.latencyMs,
              resolutionScore: verified.resolutionScore,
            });
          }
        } catch {
          // ignore single Byse error
        }
      })()
    );
  }

  // Extract OK.ru direct HLS + MP4 (essential for classic & 2010–2023 Arabic series on ArabSeed/MySeed)
  const okRuUrls = Array.from(
    new Set(
      serverEntries
        .filter((e) => e.url && /ok\.ru\/videoembed\/\d+/i.test(e.url))
        .map((e) => (e.url.startsWith('//') ? `https:${e.url}` : e.url))
    )
  );
  for (const okUrl of okRuUrls.slice(0, 2)) {
    probeTasks.push(
      (async () => {
        const okStreams = await resolveOkRuDirectStreams({
          embedUrl: okUrl,
          subtitleLabel,
          expectedOrigLang: '',
          mediaType,
        });
        for (const s of okStreams) {
          if (!seenUrls.has(s.url)) {
            seenUrls.add(s.url);
            results.push(s);
          }
        }
      })()
    );
  }

  // Extract Dailymotion direct HLS embeds from MySeed player tabs
  const dmVideoIds = Array.from(
    new Set(
      serverEntries
        .map((e) => e.url?.match(/dailymotion\.com\/embed\/video\/([a-z0-9]+)/i)?.[1] || '')
        .filter(Boolean)
    )
  );
  for (const dmId of dmVideoIds.slice(0, 2)) {
    probeTasks.push(
      (async () => {
        const t0 = Date.now();
        const dm = await resolveDailymotionHlsUrl(dmId);
        if (!dm || seenUrls.has(dm.hlsUrl)) return;
        seenUrls.add(dm.hlsUrl);
        results.push({
          title: `المصدر العربي · ${dm.qualityLabel}`,
          url: buildStreamProxyUrl('hls', dm.hlsUrl, 'https://www.dailymotion.com/'),
          sourceType: 'video',
          subtitleLabel,
          providerName: 'NYXO Arabic HLS',
          isBackup: false,
          supportsSubtitles: false,
          latencyMs: Math.max(1, Date.now() - t0),
          resolutionScore: dm.height,
        });
      })()
    );
  }

  await Promise.all(probeTasks);
  return results;
}

async function resolveDailymotionHlsUrl(
  videoId: string
): Promise<{ hlsUrl: string; height: number; qualityLabel: string } | null> {
  const headers = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
    Referer: 'https://www.dailymotion.com/',
  };
  try {
    const metaRes = await fetch(
      `https://www.dailymotion.com/player/metadata/video/${encodeURIComponent(videoId)}`,
      { signal: AbortSignal.timeout(4500), headers }
    );
    if (!metaRes.ok) return null;
    const meta = await metaRes.json().catch(() => null);
    const candidates: string[] = [];
    if (Array.isArray(meta?.qualities?.auto)) {
      for (const q of meta.qualities.auto) {
        if (typeof q?.url === 'string' && q.url.includes('.m3u8')) candidates.push(q.url);
      }
    }
    for (const key of ['1080', '720', '480', '380']) {
      const arr = meta?.qualities?.[key];
      if (Array.isArray(arr)) {
        for (const q of arr) {
          if (typeof q?.url === 'string' && q.url.includes('.m3u8')) candidates.push(q.url);
        }
      }
    }
    for (const hlsUrl of candidates) {
      const checkRes = await fetch(hlsUrl, { signal: AbortSignal.timeout(4000), headers });
      if (!checkRes.ok) continue;
      const body = await checkRes.text();
      if (!body.trimStart().startsWith('#EXTM3U')) continue;

      let maxHeight = 0;
      for (const line of body.split(/\r?\n/)) {
        if (!line.startsWith('#EXT-X-STREAM-INF')) continue;
        const rm = line.match(/RESOLUTION=\d+x(\d+)/i);
        const nm = line.match(/NAME="(\d+)"/i);
        const h = rm ? parseInt(rm[1], 10) : nm ? parseInt(nm[1], 10) : 0;
        if (h > maxHeight) maxHeight = h;
      }
      const effectiveHeight = maxHeight || 360;
      const qualityLabel =
        effectiveHeight >= 1080
          ? '1080p'
          : effectiveHeight >= 720
          ? '720p'
          : effectiveHeight >= 480
          ? '480p'
          : `${effectiveHeight}p`;
      return { hlsUrl, height: effectiveHeight, qualityLabel };
    }
    return null;
  } catch {
    return null;
  }
}

async function findArabicDailymotionHlsSources(params: {
  title: string;
  mediaType: MediaType;
  seasonNumber: number;
  episodeNumber: number;
  tracker?: UpstreamProbeTracker;
}): Promise<Array<WebSourceLink & { resolutionScore?: number }>> {
  const { title, mediaType, seasonNumber, episodeNumber, tracker } = params;
  const cleanTitle = title.replace(/\s*\(\d{4}\)\s*/g, '').trim();
  if (!cleanTitle) return [];

  const isMovie = mediaType === 'movie';
  // Allow 5+ minute episodes so short sitcoms/cartoons (بكار, شباب البومب) are never dropped, while blocking trailers
  const minSeconds = isMovie ? 40 * 60 : 5 * 60;

  const normalizedVariant = stripArabicDiacriticsAndHamzaKeepTa(cleanTitle);
  const colonBase = normalizedVariant.split(/[:\-–—]/)[0]?.trim() || '';
  const queries = isMovie
    ? Array.from(
        new Set(
          [
            `فيلم ${cleanTitle} كامل`,
            `فيلم ${normalizedVariant}`,
            colonBase && colonBase !== normalizedVariant ? `فيلم ${colonBase} كامل` : '',
            colonBase && colonBase !== normalizedVariant ? colonBase : '',
            cleanTitle,
          ].filter(Boolean)
        )
      )
    : Array.from(
        new Set(
          [
            seasonNumber > 1
              ? `مسلسل ${cleanTitle} الجزء ${seasonNumber} الحلقة ${episodeNumber}`
              : `مسلسل ${cleanTitle} الحلقة ${episodeNumber}`,
            `${normalizedVariant} الحلقة ${episodeNumber}`,
            `${cleanTitle} الحلقة ${episodeNumber}`,
            `${normalizedVariant} ${episodeNumber}`,
          ].filter(Boolean)
        )
      );

  const scored: Array<{ id: string; title: string; owner: string; score: number }> = [];
  const seenIds = new Set<string>();

  for (const searchQuery of queries) {
    try {
      const res = await fetch(
        `https://api.dailymotion.com/videos?search=${encodeURIComponent(
          searchQuery
        )}&fields=id,title,duration,owner.screenname&limit=20`,
        {
          signal: AbortSignal.timeout(4500),
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
          },
        }
      );
      if (!res.ok) {
        if (tracker && res.status >= 500) tracker.hadUpstreamError = true;
        continue;
      }
      if (tracker) tracker.respondedCount++;
      const json = await res.json().catch(() => null);
      const list: any[] = Array.isArray(json?.list) ? json.list : [];

      for (const v of list) {
        const vid = String(v?.id || '');
        const vidTitle = String(v?.title || '');
        const dur = Number(v?.duration) || 0;
        const owner = String(v?.['owner.screenname'] || '');
        if (!vid || !vidTitle || dur < minSeconds || seenIds.has(vid)) continue;

        if (!isStrictArabicWorkMatch(cleanTitle, vidTitle, mediaType, seasonNumber)) {
          continue;
        }
        const normVid = normalizeArabicText(vidTitle);
        if (!isMovie && normVid.includes('فيلم') && dur > 110 * 60) {
          continue;
        }
        if (!isMovie && !matchesEpisodeNumber(normVid, episodeNumber)) {
          continue;
        }

        seenIds.add(vid);
        let score = 30;
        if (normVid.includes('كامل') || normVid.includes('كامله')) score += 6;
        if (!isMovie && new RegExp(`حلقه\\s*0?${episodeNumber}(?:\\D|$)`).test(normVid)) {
          score += 14;
        }
        if (dur >= 25 * 60 && dur <= 85 * 60 && !isMovie) score += 5;
        scored.push({ id: vid, title: vidTitle, owner, score });
      }
      if (scored.length >= 4) break;
    } catch {
      if (tracker) tracker.hadUpstreamError = true;
    }
  }

  if (scored.length === 0) return [];
  scored.sort((a, b) => b.score - a.score);

  const verified = await Promise.all(
    scored.slice(0, 4).map(async (item, idx) => {
      const t0 = Date.now();
      const resolved = await resolveDailymotionHlsUrl(item.id);
      if (!resolved) return null;
      return {
        title: `مصدر عربي بديل ${idx + 1} · ${resolved.qualityLabel}`,
        url: buildStreamProxyUrl('hls', resolved.hlsUrl, 'https://www.dailymotion.com/'),
        sourceType: 'video' as SourceType,
        subtitleLabel: 'النسخة الأصلية (عربي)',
        providerName: 'NYXO Arabic Backup',
        isBackup: true,
        supportsSubtitles: false,
        latencyMs: Math.max(1, Date.now() - t0),
        resolutionScore: resolved.height,
      };
    })
  );

  return verified.filter((x): x is NonNullable<typeof x> => Boolean(x)).slice(0, 2);
}

async function lookupArabicDailymotionCatalogFallback(params: {
  query: string;
  preferType: MediaType;
  typeExplicit: boolean;
  excludeSet?: Set<string>;
}): Promise<{
  title: string;
  mediaType: MediaType;
  seasonsCount: number;
  episodesCount: number;
} | null> {
  const { query, preferType, typeExplicit, excludeSet = new Set() } = params;
  const cleanTitle = query.replace(/\b(?:مسلسل|فيلم|فلم|كرتون)\b/gi, '').trim() || query;
  if (!cleanTitle || isExcludedCandidate(excludeSet, cleanTitle)) return null;

  try {
    const res = await fetch(
      `https://api.dailymotion.com/videos?search=${encodeURIComponent(cleanTitle)}&fields=id,title,duration&limit=15`,
      { signal: AbortSignal.timeout(4500) }
    );
    if (!res.ok) return null;
    const json = await res.json().catch(() => null);
    const list: any[] = Array.isArray(json?.list) ? json.list : [];

    let movieHits = 0;
    let seriesHits = 0;
    let maxEp = 0;

    for (const v of list) {
      const vTitle = String(v?.title || '');
      const dur = Number(v?.duration) || 0;
      if (!vTitle || dur < 300) continue;
      if (/ملخص|اعلان|برومو|تريلر|مقالب|اغنية/.test(normalizeArabicText(vTitle))) continue;
      const overlap = computeArabicTitleOverlap(cleanTitle, vTitle);
      if (overlap.ratio < 0.75) continue;

      const norm = normalizeArabicText(vTitle);
      const epM = norm.match(/(?:الحلقه|حلقه|episode)\s*0?(\d{1,3})\b/);
      if (epM || /مسلسل/.test(norm)) {
        seriesHits++;
        if (epM) maxEp = Math.max(maxEp, parseInt(epM[1], 10));
      } else if (/فيلم|فلم/.test(norm) || dur >= 45 * 60) {
        movieHits++;
      }
    }

    if (seriesHits === 0 && movieHits === 0) return null;
    const resolvedType: MediaType = typeExplicit
      ? preferType
      : seriesHits >= movieHits
      ? 'series'
      : 'movie';
    if (typeExplicit && preferType === 'movie' && movieHits === 0) return null;

    return {
      title: cleanTitle,
      mediaType: resolvedType,
      seasonsCount: 1,
      episodesCount: resolvedType === 'movie' ? 1 : Math.max(15, Math.min(60, maxEp || 30)),
    };
  } catch {
    return null;
  }
}

function buildArabicFallbackSeasons(params: {
  title: string;
  seasonsCount: number;
  episodesPerSeason: number;
  year: number;
  posterUrl: string;
  subtitleLabel: string;
}): SeasonData[] {
  const { title, seasonsCount, episodesPerSeason, year, posterUrl, subtitleLabel } = params;
  const clampedSeasons = Math.min(20, Math.max(1, seasonsCount));
  const totalEps = Math.min(500, Math.max(1, episodesPerSeason));

  return Array.from({ length: clampedSeasons }, (_, sIdx) => {
    const seasonNumber = sIdx + 1;
    // Note: if single season, use totalEps directly; otherwise default 30 per Ramadan season unless explicitly reasonable
    const epCount =
      clampedSeasons === 1
        ? totalEps
        : totalEps >= clampedSeasons * 8
        ? Math.max(8, Math.round(totalEps / clampedSeasons))
        : Math.max(1, Math.min(45, totalEps));
    const episodes: EpisodeItem[] = Array.from({ length: epCount }, (__, eIdx) => {
      const epNum = eIdx + 1;
      return {
        number: epNum,
        title: `${title} - الحلقة ${epNum}`,
        durationSeconds: 40 * 60,
        streamUrl: '',
        embedUrl: '',
        subtitleUrl: '',
        sourceType: 'video',
        airDate: String(year),
        thumbnail: posterUrl,
        streamSeason: seasonNumber,
        streamEpisode: epNum,
      };
    });

    return {
      id: `season_${seasonNumber}`,
      seasonNumber,
      title: `الموسم ${seasonNumber}`,
      year,
      episodeCount: episodes.length,
      subtitleStatus: subtitleLabel,
      episodes,
    };
  });
}

function extractEpisodeMetaInfo(
  meta: any,
  fallbackNum: number,
  fallbackYear: number | null,
  keepCompactSummary: boolean
) {
  const released =
    typeof meta?.released === 'string'
      ? meta.released.slice(0, 10)
      : typeof meta?.firstAired === 'string'
      ? meta.firstAired.slice(0, 10)
      : typeof meta?.airdate === 'string'
      ? meta.airdate.slice(0, 10)
      : String(fallbackYear || 2020);

  const rawThumb =
    typeof meta?.thumbnail === 'string'
      ? meta.thumbnail
      : meta?.image?.original || meta?.image?.medium || '';
  const rawSummary =
    typeof meta?.overview === 'string'
      ? meta.overview.trim()
      : typeof meta?.description === 'string'
      ? meta.description.trim()
      : typeof meta?.summary === 'string'
      ? meta.summary.replace(/<[^>]+>/g, '').trim()
      : '';

  const epTitle = String(meta?.name || meta?.title || `الحلقة ${fallbackNum}`);

  return {
    released,
    thumbnail: rawThumb,
    summary: keepCompactSummary ? '' : rawSummary.slice(0, 140),
    title: epTitle,
    durationSeconds: (Number(meta?.runtime) || 24) * 60,
    isFiller: false,
  };
}

function buildAnimeUnifiedSeasons(params: {
  anilistRes: AniListResult;
  cinemetaVideos: any[];
  tvMazeEpisodes: any[];
  imdbId: string;
  tmdbId: string;
  tmdbSeason?: number;
  tmdbEpisodeOffset?: number;
  tvdbSeason?: number;
  subtitleLabel: string;
  seasonNumberBase?: number;
  partLabel?: string;
}): SeasonData[] {
  const {
    anilistRes,
    cinemetaVideos,
    tvMazeEpisodes,
    imdbId,
    tmdbId,
    tmdbSeason = 1,
    tmdbEpisodeOffset = 0,
    tvdbSeason,
    subtitleLabel,
    seasonNumberBase = 1,
    partLabel,
  } = params;

  const regularCinemeta = cinemetaVideos
    .filter((v) => Number(v?.season) > 0 && Number(v?.episode ?? v?.number) > 0)
    .sort(
      (a, b) =>
        Number(a.season) - Number(b.season) ||
        Number(a.episode ?? a.number ?? 0) - Number(b.episode ?? b.number ?? 0)
    );

  let metaSlice: any[] = [];
  if (regularCinemeta.length > 0) {
    if (tmdbSeason === 1) {
      metaSlice = regularCinemeta.slice(tmdbEpisodeOffset);
    } else if (tvdbSeason) {
      const tvdbFiltered = regularCinemeta.filter((v) => Number(v.season) === tvdbSeason);
      metaSlice = tvdbFiltered.length > 0 ? tvdbFiltered.slice(tmdbEpisodeOffset) : [];
    }
  } else if (tvMazeEpisodes.length > 0 && tmdbSeason === 1) {
    metaSlice = tvMazeEpisodes.slice(tmdbEpisodeOffset);
  }

  const totalEps = anilistRes.episodes || (metaSlice.length > 0 ? metaSlice.length : 24);
  const keepCompactSummary = totalEps > 120;

  const allEpisodes: EpisodeItem[] = Array.from({ length: totalEps }, (_, idx) => {
    const epNum = idx + 1;
    const streamEp = tmdbEpisodeOffset + epNum;
    const meta = metaSlice[idx];
    const info = extractEpisodeMetaInfo(meta, epNum, anilistRes.year, keepCompactSummary);
    const servers = buildVerifiedEmbedServers(
      imdbId,
      'anime',
      tmdbSeason,
      streamEp,
      subtitleLabel,
      tmdbId
    );

    return {
      number: epNum,
      title: info.title,
      durationSeconds: info.durationSeconds,
      streamUrl: '',
      embedUrl: '',
      subtitleUrl: '',
      sourceType: 'video',
      airDate: info.released,
      summary: info.summary,
      thumbnail: info.thumbnail,
      streamSeason: tmdbSeason,
      streamEpisode: streamEp,
      imdbId,
      tmdbId,
      anilistId: anilistRes.id,
      anilistEpisode: epNum,
      isFiller: info.isFiller,
    };
  });

  // Keep under Firestore 500-episodes-per-doc rule cleanly
  const chunks: SeasonData[] = [];
  const chunkLimit = 500;
  for (let i = 0; i < allEpisodes.length; i += chunkLimit) {
    const slice = allEpisodes.slice(i, i + chunkLimit);
    const sNum = seasonNumberBase + Math.floor(i / chunkLimit);
    const baseTitle = partLabel || `الموسم ${sNum}`;
    const chunkTitle =
      allEpisodes.length > chunkLimit
        ? `${baseTitle} (${i + 1}–${i + slice.length})`
        : baseTitle;

    chunks.push({
      id: `season_${sNum}`,
      seasonNumber: sNum,
      title: chunkTitle,
      year: anilistRes.year || 2020,
      episodeCount: slice.length,
      subtitleStatus: `أساسي · ${subtitleLabel}`,
      episodes: slice,
    });
  }

  return chunks;
}

async function buildUnifiedAnimeFranchiseSeasons(params: {
  baseAnilist: AniListResult;
  cinemetaVideos: any[];
  tvMazeEpisodes: any[];
  baseImdbId: string;
  baseTmdbInfo: ResolvedIdsResult;
  subtitleLabel: string;
}): Promise<SeasonData[]> {
  const {
    baseAnilist,
    cinemetaVideos,
    tvMazeEpisodes,
    baseImdbId,
    baseTmdbInfo,
    subtitleLabel,
  } = params;

  // Pre-warm Fribb anime-lists cache once so parallel relation mapping never fires redundant Wikidata floods
  await getAnimeMappings();

  const seasons: SeasonData[] = [];

  // 1) Main Canon Story (Season Numbers 1..99)
  const mainSeasons = buildAnimeUnifiedSeasons({
    anilistRes: baseAnilist,
    cinemetaVideos,
    tvMazeEpisodes,
    imdbId: baseImdbId,
    tmdbId: baseTmdbInfo.tmdbId,
    tmdbSeason: baseTmdbInfo.tmdbSeason || 1,
    tmdbEpisodeOffset: baseTmdbInfo.tmdbEpisodeOffset || 0,
    tvdbSeason: baseTmdbInfo.tvdbSeason,
    subtitleLabel,
    seasonNumberBase: 1,
    partLabel:
      baseAnilist.relatedWorks.some((r) => r.relationType === 'SEQUEL' && r.mediaType !== 'movie')
        ? `${baseAnilist.title} · الجزء 1`
        : 'الموسم 1',
  });
  seasons.push(...mainSeasons);

  const canonParts = baseAnilist.relatedWorks
    .filter(
      (r) =>
        r.mediaType !== 'movie' &&
        (r.relationType === 'SEQUEL' || r.relationType === 'PREQUEL')
    )
    .sort((a, b) => (a.year || 9999) - (b.year || 9999))
    .slice(0, 10);

  let nextCanonSeasonNum =
    (mainSeasons[mainSeasons.length - 1]?.seasonNumber || 1) + 1;

  const resolvedParts = await Promise.all(
    canonParts.map(async (rel) => {
      const relFribb = await lookupAnimeTmdbFromFribb({
        imdbId: baseImdbId,
        malId: rel.malId ?? undefined,
        anilistId: rel.anilistId,
      });
      return { rel, relFribb };
    })
  );

  for (const { rel, relFribb } of resolvedParts) {
    if (nextCanonSeasonNum >= 100) break;
    const epCount = Math.min(500, Math.max(1, rel.episodes || 13));
    const sNum = nextCanonSeasonNum++;
    const effectiveTmdbId = relFribb.tmdbId || baseTmdbInfo.tmdbId;
    const effectiveImdbId = relFribb.imdbId || baseImdbId;
    const streamSeason = relFribb.tmdbSeason || sNum;
    const epOffset = relFribb.tmdbEpisodeOffset || 0;

    const episodes: EpisodeItem[] = Array.from({ length: epCount }, (_, idx) => {
      const epNum = idx + 1;
      const streamEp = epOffset + epNum;
      const servers = buildVerifiedEmbedServers(
        effectiveImdbId,
        'anime',
        streamSeason,
        streamEp,
        subtitleLabel,
        effectiveTmdbId
      );
      return {
        number: epNum,
        title: `${rel.title} · الحلقة ${epNum}`,
        durationSeconds: 24 * 60,
        streamUrl: '',
        embedUrl: '',
        subtitleUrl: '',
        sourceType: 'video',
        airDate: String(rel.year || baseAnilist.year || 2022),
        thumbnail: rel.posterUrl || baseAnilist.banner || '',
        streamSeason,
        streamEpisode: streamEp,
        imdbId: effectiveImdbId,
        tmdbId: effectiveTmdbId,
        anilistId: rel.anilistId,
        anilistEpisode: epNum,
      };
    });

    seasons.push({
      id: `season_${sNum}`,
      seasonNumber: sNum,
      title: rel.title,
      year: rel.year || baseAnilist.year || 2022,
      episodeCount: episodes.length,
      subtitleStatus: `أساسي · ${subtitleLabel}`,
      episodes,
    });
  }

  // 2) Related Movies (Season Numbers 100..149)
  const movieWorks = baseAnilist.relatedWorks
    .filter((r) => r.mediaType === 'movie')
    .sort((a, b) => (a.year || 9999) - (b.year || 9999))
    .slice(0, 12);

  const resolvedMovies = await Promise.all(
    movieWorks.map(async (mv, idx) => {
      const fribb = await lookupAnimeTmdbFromFribb({
        imdbId: '',
        malId: mv.malId ?? undefined,
        anilistId: mv.anilistId,
      });
      let mvImdb = fribb.imdbId;
      const mvTmdb = fribb.tmdbId;
      if (!mvImdb && idx < 4) {
        const imdbHit = await lookupImdbSuggestionSingle(mv.title, 'movie');
        if (imdbHit) {
          mvImdb = imdbHit.imdbId;
        }
      }
      const servers = buildVerifiedEmbedServers(
        mvImdb,
        'movie',
        1,
        1,
        subtitleLabel,
        mvTmdb
      );
      const sNum = 100 + idx;
      const movieEp: EpisodeItem = {
        number: 1,
        title: mv.title,
        durationSeconds: 92 * 60,
        streamUrl: '',
        embedUrl: '',
        subtitleUrl: '',
        sourceType: 'video',
        airDate: String(mv.year || baseAnilist.year || 2015),
        thumbnail: mv.posterUrl || baseAnilist.poster || '',
        streamSeason: 1,
        streamEpisode: 1,
        imdbId: mvImdb,
        tmdbId: mvTmdb,
        anilistId: mv.anilistId,
        anilistEpisode: 1,
      };
      return {
        id: `season_${sNum}`,
        seasonNumber: sNum,
        title: mv.title,
        year: mv.year || baseAnilist.year || 2015,
        episodeCount: 1,
        subtitleStatus: `فيلم مرتبط · ${subtitleLabel}`,
        episodes: [movieEp],
      } satisfies SeasonData;
    })
  );
  seasons.push(...resolvedMovies);

  // 3) Specials / OVAs / Side Stories (Season Numbers 150..199)
  const specialWorks = baseAnilist.relatedWorks
    .filter(
      (r) =>
        r.mediaType !== 'movie' &&
        r.relationType !== 'SEQUEL' &&
        r.relationType !== 'PREQUEL'
    )
    .sort((a, b) => (a.year || 9999) - (b.year || 9999))
    .slice(0, 10);

  let nextSpecialNum = 150;
  for (const sp of specialWorks) {
    if (nextSpecialNum >= 199) break;
    const spFribb = await lookupAnimeTmdbFromFribb({
      imdbId: '',
      malId: sp.malId ?? undefined,
      anilistId: sp.anilistId,
    });
    const epCount = Math.min(50, Math.max(1, sp.episodes || 1));
    const sNum = nextSpecialNum++;
    const spTmdb = spFribb.tmdbId || baseTmdbInfo.tmdbId;
    const spImdb = spFribb.imdbId || baseImdbId;
    const spSeason = spFribb.tmdbSeason || 0;
    const spOffset = spFribb.tmdbEpisodeOffset || 0;

    const episodes: EpisodeItem[] = Array.from({ length: epCount }, (_, idx) => {
      const epNum = idx + 1;
      const streamEp = spOffset + epNum;
      const servers = buildVerifiedEmbedServers(
        spImdb,
        'anime',
        spSeason,
        streamEp,
        subtitleLabel,
        spTmdb
      );
      return {
        number: epNum,
        title: epCount === 1 ? sp.title : `${sp.title} · ${epNum}`,
        durationSeconds: 24 * 60,
        streamUrl: '',
        embedUrl: '',
        subtitleUrl: '',
        sourceType: 'video',
        airDate: String(sp.year || baseAnilist.year || 2015),
        thumbnail: sp.posterUrl || baseAnilist.poster || '',
        streamSeason: spSeason,
        streamEpisode: streamEp,
        imdbId: spImdb,
        tmdbId: spTmdb,
        anilistId: sp.anilistId,
        anilistEpisode: epNum,
        isFiller: false,
      };
    });

    seasons.push({
      id: `season_${sNum}`,
      seasonNumber: sNum,
      title: sp.title,
      year: sp.year || baseAnilist.year || 2015,
      episodeCount: episodes.length,
      subtitleStatus: `محتوى إضافي · ${subtitleLabel}`,
      episodes,
    });
  }

  return seasons.sort((a, b) => a.seasonNumber - b.seasonNumber);
}

function groupCinemetaVideosBySeason(
  videos: any[],
  imdbId: string,
  tmdbId: string,
  mediaType: MediaType,
  subtitleLabel: string,
  fallbackYear: number
): SeasonData[] {
  const bySeason = new Map<number, EpisodeItem[]>();

  for (const v of videos) {
    const rawSeason = Number(v?.season);
    const eNum = Number(v?.episode ?? v?.number);
    if (Number.isNaN(rawSeason) || Number.isNaN(eNum) || eNum <= 0) continue;
    // Map season 0 (specials) cleanly to 150 so main seasons remain 1..99
    const sNum = rawSeason === 0 ? 150 : rawSeason;
    const streamSeasonNum = rawSeason === 0 ? 0 : sNum;

    const list = bySeason.get(sNum) || [];
    const servers = buildVerifiedEmbedServers(
      imdbId,
      mediaType,
      streamSeasonNum,
      eNum,
      subtitleLabel,
      tmdbId
    );
    const epTitle = String(v.name || v.title || `الحلقة ${eNum}`);
    const overview = typeof v.overview === 'string' ? v.overview.trim().slice(0, 140) : '';
    list.push({
      number: eNum,
      title: epTitle,
      durationSeconds: (Number(v.runtime) || (mediaType === 'anime' ? 24 : 45)) * 60,
      streamUrl: '',
      embedUrl: '',
      subtitleUrl: '',
      sourceType: 'video',
      airDate: typeof v.released === 'string' ? v.released.slice(0, 10) : String(fallbackYear),
      summary: overview,
      thumbnail: typeof v.thumbnail === 'string' ? v.thumbnail : '',
      streamSeason: streamSeasonNum,
      streamEpisode: eNum,
      imdbId,
      tmdbId,
      isFiller: false,
    });
    bySeason.set(sNum, list);
  }

  return Array.from(bySeason.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([sNum, eps]) => {
      eps.sort((a, b) => a.number - b.number);
      const sliced = eps.slice(0, 500);
      const isSpecialBucket = sNum >= 150;
      return {
        id: `season_${sNum}`,
        seasonNumber: sNum,
        title: isSpecialBucket ? 'حلقات إضافية و OVA' : `الموسم ${sNum}`,
        year: fallbackYear,
        episodeCount: sliced.length,
        subtitleStatus: isSpecialBucket
          ? `محتوى إضافي · ${subtitleLabel}`
          : `أساسي · ${subtitleLabel}`,
        episodes: sliced,
      };
    });
}

function groupTvMazeEpisodesBySeason(
  episodes: any[],
  imdbId: string,
  tmdbId: string,
  mediaType: MediaType,
  subtitleLabel: string,
  fallbackYear: number
): SeasonData[] {
  const bySeason = new Map<number, EpisodeItem[]>();

  for (const ep of episodes) {
    const sNum = Number(ep?.season);
    const eNum = Number(ep?.number);
    if (!sNum || !eNum || sNum <= 0 || eNum <= 0) continue;
    const list = bySeason.get(sNum) || [];
    const servers = buildVerifiedEmbedServers(
      imdbId,
      mediaType,
      sNum,
      eNum,
      subtitleLabel,
      tmdbId
    );
    list.push({
      number: eNum,
      title: ep.name || `الحلقة ${eNum}`,
      durationSeconds: (Number(ep.runtime) || (mediaType === 'anime' ? 24 : 45)) * 60,
      streamUrl: '',
      embedUrl: '',
      subtitleUrl: '',
      sourceType: 'video',
      airDate: ep.airdate || String(fallbackYear),
      summary: typeof ep.summary === 'string' ? ep.summary.replace(/<[^>]+>/g, '').slice(0, 140) : '',
      thumbnail: ep.image?.original || ep.image?.medium || '',
      streamSeason: sNum,
      streamEpisode: eNum,
      imdbId,
      tmdbId,
    });
    bySeason.set(sNum, list);
  }

  return Array.from(bySeason.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([sNum, eps]) => ({
      id: `season_${sNum}`,
      seasonNumber: sNum,
      title: `الموسم ${sNum}`,
      year: fallbackYear,
      episodeCount: eps.length,
      subtitleStatus: `أساسي · ${subtitleLabel}`,
      episodes: eps.sort((a, b) => a.number - b.number),
    }));
}

async function isImageUrlAlive(url: string): Promise<boolean> {
  if (!url || !/^https?:\/\//i.test(url)) return false;
  try {
    const headRes = await fetch(url, {
      method: 'HEAD',
      redirect: 'follow',
      signal: AbortSignal.timeout(1800),
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
      },
    });
    if (headRes.ok) {
      const ct = (headRes.headers.get('content-type') || '').toLowerCase();
      if (!ct || ct.startsWith('image/')) return true;
    }
    if (headRes.status === 405 || headRes.status === 403) {
      const getRes = await fetch(url, {
        method: 'GET',
        redirect: 'follow',
        signal: AbortSignal.timeout(1800),
        headers: {
          Range: 'bytes=0-64',
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
        },
      });
      return getRes.ok || getRes.status === 206;
    }
    return false;
  } catch {
    return false;
  }
}

async function resolveVerifiedImageUrl(
  candidates: Array<string | undefined | null>,
  fallbackSearchTitle = ''
): Promise<string> {
  const unique = Array.from(
    new Set(candidates.map((u) => (typeof u === 'string' ? u.trim() : '')).filter(Boolean))
  );
  if (unique.length > 0) {
    const checks = await Promise.all(unique.slice(0, 6).map((u) => isImageUrlAlive(u)));
    const firstAliveIdx = checks.findIndex(Boolean);
    if (firstAliveIdx >= 0) {
      return unique[firstAliveIdx];
    }
  }
  if (fallbackSearchTitle) {
    const wikiSummary = await fetchJsonSafe(
      `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(
        fallbackSearchTitle.replace(/\s+/g, '_')
      )}`,
      2200
    );
    const wikiPoster = wikiSummary?.originalimage?.source || wikiSummary?.thumbnail?.source || '';
    if (wikiPoster && (await isImageUrlAlive(wikiPoster))) {
      return wikiPoster;
    }
  }
  return '';
}

const discoverResponseCache = new Map<string, { value: DiscoveredMediaPayload; expiresAt: number }>();
const discoverInFlight = new Map<string, Promise<DiscoveredMediaPayload>>();

export async function discoverMedia(
  rawQuery: string,
  options?: {
    anilistId?: number;
    excludeIds?: string[];
    details?: string;
    preferredType?: MediaType;
  }
): Promise<DiscoveredMediaPayload> {
  const normQuery = rawQuery.trim().toLowerCase();
  const isDirectLinkInput = /^https?:\/\//i.test(normQuery);
  const exclKey = (options?.excludeIds || []).map((x) => String(x).trim().toLowerCase()).sort().join(',');
  const cacheKey = `${normQuery}::${options?.anilistId || 0}::${options?.preferredType || 'auto'}::${(options?.details || '').trim().toLowerCase()}::${exclKey}`;

  if (!isDirectLinkInput) {
    const cached = discoverResponseCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }
  }
  const existingFlight = discoverInFlight.get(cacheKey);
  if (existingFlight) {
    return existingFlight;
  }

  const workPromise = _discoverMediaImpl(rawQuery, options).then((res) => {
    if (!isDirectLinkInput) {
      setBoundedMap(discoverResponseCache, cacheKey, { value: res, expiresAt: Date.now() + 10 * 60_000 }, 240);
    }
    return res;
  });
  discoverInFlight.set(cacheKey, workPromise);
  try {
    return await workPromise;
  } finally {
    discoverInFlight.delete(cacheKey);
  }
}

async function _discoverMediaImpl(
  rawQuery: string,
  options?: {
    anilistId?: number;
    excludeIds?: string[];
    details?: string;
    preferredType?: MediaType;
  }
): Promise<DiscoveredMediaPayload> {
  const safeRawQuery = typeof rawQuery === 'string' ? rawQuery.trim() : '';
  if (!safeRawQuery && !options?.anilistId) {
    throw new MediaNotFoundError('يرجى كتابة اسم الفيلم أو المسلسل أو الأنمي للبحث.');
  }
  let intent = await parseUserQueryIntent(safeRawQuery, options?.details, options?.preferredType);
  const excludeSet = new Set<string>(
    (options?.excludeIds || [])
      .flatMap((id) => {
        const s = String(id || '').trim().toLowerCase();
        const k = normalizeMatchKey(s);
        return [s, k].filter(Boolean);
      })
  );

  // Direct stream / embed link pasted by user
  if (intent.directUrl) {
    if (!isSafeExternalTargetUrl(intent.directUrl)) {
      throw new MediaNotFoundError('الرابط المدخل غير مسموح به أو غير صالح.');
    }
    const detected = detectDirectUrl(intent.directUrl) || {
      url: intent.directUrl,
      sourceType: 'embed' as SourceType,
    };
    return {
      title: intent.arabicTitle,
      originalTitle: rawQuery.trim(),
      mediaType: intent.mediaType || 'movie',
      year: new Date().getFullYear(),
      totalEpisodes: 1,
      totalSeasons: 1,
      requestedSeason: 1,
      hasMoreSeasons: false,
      remainingSeasonsCount: 0,
      subtitleLanguage: 'حسب المصدر',
      posterUrl: '',
      backdropUrl: '',
      synopsis: 'تمت إضافة رابط المشاهدة المباشر إلى مكتبتك.',
      rating: '',
      genres: ['بث مباشر'],
      externalId: `direct_${Date.now()}`,
      imdbId: '',
      provider: 'رابط مباشر',
      seasons: [
        {
          id: 'season_1',
          seasonNumber: 1,
          title: 'المشاهدة المباشرة',
          year: new Date().getFullYear(),
          episodeCount: 1,
          subtitleStatus: 'مباشر',
          episodes: [
            {
              number: 1,
              title: 'تشغيل مباشر',
              durationSeconds: 3600,
              streamUrl: detected.sourceType === 'video' ? detected.url : '',
              embedUrl: detected.sourceType !== 'video' ? detected.url : '',
              subtitleUrl: '',
              sourceType: detected.sourceType,
              airDate: String(new Date().getFullYear()),
            },
          ],
        },
      ],
      webSources: [],
    };
  }

  let isArabicWork = intent.isArabicOrigin;
  let subtitleLabel = isArabicWork
    ? 'النسخة الأصلية (عربي)'
    : intent.wantsArabicSubtitles
    ? 'مترجم للعربية'
    : 'النسخة الأصلية';

  // Ensure exclusion loops also test the literal rawQuery, not only Gemini's corrected spelling
  let searchCandidates = Array.from(
    new Set(
      [
        ...(excludeSet.size > 0 ? [rawQuery.trim()] : []),
        intent.cleanTitle,
        intent.arabicTitle,
        ...intent.searchVariants,
      ].filter(Boolean)
    )
  );

  const targetAnilistId = options?.anilistId || intent.resolvedAnilistId;
  const shouldProbeAniList =
    Boolean(targetAnilistId) || (!isArabicWork && intent.mediaType === 'anime');

  let [anilistCandidate, imdbSuggestionHit, wikiArabic, elCinemaArabic, mySeedArabic] = await Promise.all([
    targetAnilistId
      ? lookupAniListAnime({ anilistId: targetAnilistId, excludeSet })
      : shouldProbeAniList && searchCandidates[0]
      ? lookupAniListAnime({ title: searchCandidates[0], excludeSet })
      : Promise.resolve(null),
    targetAnilistId || intent.resolvedImdbId || isArabicWork || !searchCandidates[0]
      ? Promise.resolve(null)
      : lookupImdbSuggestion(
          searchCandidates[0],
          intent.mediaType,
          searchCandidates.slice(1),
          excludeSet,
          intent.yearEstimate,
          intent.typeExplicit
        ),
    isArabicWork && !targetAnilistId
      ? lookupArabicWikipediaAndWikidata(
          searchCandidates,
          intent.mediaType,
          intent.typeExplicit,
          excludeSet
        )
      : Promise.resolve(null),
    isArabicWork && !targetAnilistId
      ? lookupElCinemaArabicWork(
          searchCandidates,
          intent.mediaType,
          intent.typeExplicit,
          excludeSet
        )
      : Promise.resolve(null),
    isArabicWork && !targetAnilistId
      ? lookupMySeedArabicCatalog({
          queries: searchCandidates,
          preferType: intent.mediaType,
          typeExplicit: intent.typeExplicit,
          excludeSet,
        })
      : Promise.resolve(null),
  ]);

  // If ElCinema found a close variant (e.g. الحلنجي -> الحلانجي) and MySeed missed the first spelling, retry MySeed once with ElCinema altTitles
  if (isArabicWork && !mySeedArabic && elCinemaArabic?.altTitles?.length) {
    mySeedArabic = await lookupMySeedArabicCatalog({
      queries: elCinemaArabic.altTitles,
      preferType: elCinemaArabic.mediaType || intent.mediaType,
      typeExplicit: Boolean(intent.typeExplicit || elCinemaArabic.mediaType),
      excludeSet,
    });
  }

  let imdbMatch = imdbSuggestionHit;
  if (!imdbMatch && !targetAnilistId && !intent.resolvedImdbId && !isArabicWork) {
    imdbMatch = await lookupCinemetaCatalogFallback(
      searchCandidates[0],
      intent.mediaType,
      excludeSet,
      intent.yearEstimate,
      intent.typeExplicit
    );
  }
  let tmdbSearchHit: Awaited<ReturnType<typeof lookupTmdbSearchFallback>> = null;
  if (!imdbMatch && !targetAnilistId && !intent.resolvedImdbId && !isArabicWork) {
    tmdbSearchHit = await lookupTmdbSearchFallback({
      query: searchCandidates[0],
      preferType: intent.mediaType,
      typeExplicit: intent.typeExplicit,
      excludeSet,
      yearEstimate: intent.yearEstimate,
    });
    if (tmdbSearchHit?.imdbId) {
      imdbMatch = {
        imdbId: tmdbSearchHit.imdbId,
        title: tmdbSearchHit.title,
        year: tmdbSearchHit.year,
        posterUrl: tmdbSearchHit.posterUrl,
        isSeries: tmdbSearchHit.isSeries,
      };
    }
  }

  if (
    !anilistCandidate &&
    !targetAnilistId &&
    !isArabicWork &&
    !intent.typeExplicit &&
    imdbMatch?.imdbId &&
    imdbMatch.isSeries
  ) {
    const fribbHint = await lookupAnimeTmdbFromFribb({ imdbId: imdbMatch.imdbId });
    if (fribbHint.anilistId) {
      anilistCandidate = await lookupAniListAnime({ anilistId: fribbHint.anilistId, excludeSet });
    }
  }

  // Typo-rescue: only spend a Gemini intent call if fast catalog lookup missed completely
  if (
    !anilistCandidate &&
    !imdbMatch &&
    !wikiArabic &&
    !elCinemaArabic &&
    !mySeedArabic &&
    !targetAnilistId &&
    !intent.resolvedImdbId &&
    !shouldUseGeminiUpfrontForQuery(rawQuery, options?.details)
  ) {
    const aiIntent = await parseUserQueryIntent(rawQuery, options?.details, options?.preferredType, true);
    if (normalizeMatchKey(aiIntent.cleanTitle) !== normalizeMatchKey(intent.cleanTitle)) {
      intent = aiIntent;
      isArabicWork = intent.isArabicOrigin;
      subtitleLabel = isArabicWork
        ? 'النسخة الأصلية (عربي)'
        : intent.wantsArabicSubtitles
        ? 'مترجم للعربية'
        : 'النسخة الأصلية';
      searchCandidates = Array.from(
        new Set([intent.cleanTitle, intent.arabicTitle, ...intent.searchVariants].filter(Boolean))
      );
      const retryProbeAnime =
        !isArabicWork &&
        (intent.mediaType === 'anime' || (!intent.typeExplicit && options?.preferredType !== 'movie'));
      [anilistCandidate, imdbMatch, wikiArabic, elCinemaArabic, mySeedArabic] = await Promise.all([
        retryProbeAnime
          ? lookupAniListAnime({ title: searchCandidates[0], excludeSet })
          : Promise.resolve(null),
        isArabicWork
          ? Promise.resolve(null)
          : lookupImdbSuggestion(
              searchCandidates[0],
              intent.mediaType,
              searchCandidates.slice(1),
              excludeSet,
              intent.yearEstimate,
              intent.typeExplicit
            ),
        isArabicWork
          ? lookupArabicWikipediaAndWikidata(
              searchCandidates,
              intent.mediaType,
              intent.typeExplicit,
              excludeSet
            )
          : Promise.resolve(null),
        isArabicWork
          ? lookupElCinemaArabicWork(
              searchCandidates,
              intent.mediaType,
              intent.typeExplicit,
              excludeSet
            )
          : Promise.resolve(null),
        isArabicWork
          ? lookupMySeedArabicCatalog({
              queries: searchCandidates,
              preferType: intent.mediaType,
              typeExplicit: intent.typeExplicit,
              excludeSet,
            })
          : Promise.resolve(null),
      ]);
      if (!imdbMatch && !isArabicWork) {
        imdbMatch = await lookupCinemetaCatalogFallback(
          searchCandidates[0],
          intent.mediaType,
          excludeSet,
          intent.yearEstimate,
          intent.typeExplicit
        );
      }
    }
  }

  // Only keep an opportunistic AniList hit when type was NOT explicit if it's an exact-title TV anime series (prevents false anime hits on e.g. "The Matrix")
  const normSearchKey = normalizeMatchKey(searchCandidates[0] || '');
  const anilistRes =
    intent.mediaType === 'anime' || Boolean(targetAnilistId)
      ? anilistCandidate
      : anilistCandidate &&
        anilistCandidate.format === 'TV' &&
        (anilistCandidate.episodes || 0) >= 6 &&
        normalizeMatchKey(anilistCandidate.title) === normSearchKey
      ? anilistCandidate
      : null;

  let resolvedAnilist = anilistRes;
  if (!resolvedAnilist && excludeSet.size > 0 && intent.mediaType === 'anime') {
    for (const candidate of searchCandidates.slice(1)) {
      resolvedAnilist = await lookupAniListAnime({ title: candidate, excludeSet });
      if (resolvedAnilist) break;
    }
  }

  const candidateWikiImdb =
    wikiArabic?.imdbId && /^tt\d+$/.test(wikiArabic.imdbId) ? wikiArabic.imdbId : '';
  let effectiveImdbId = intent.resolvedImdbId || candidateWikiImdb || (!isArabicWork ? imdbMatch?.imdbId : '') || '';
  let effectiveTmdbId = wikiArabic?.tmdbId || tmdbSearchHit?.tmdbId || '';
  if (isExcludedCandidate(excludeSet, effectiveImdbId, effectiveTmdbId)) {
    effectiveImdbId = '';
    effectiveTmdbId = '';
  }

  let tmdbForeignOverrideTitle = '';
  let tmdbForeignOrigLang = '';
  let tmdbArabicPoster = '';
  let tmdbArabicSynopsis = '';
  let tmdbArabicYear = 0;

  const mySeedIsStubOrEmpty =
    !mySeedArabic ||
    (mySeedArabic.mediaType !== 'movie' &&
      mySeedArabic.seasons.length <= 1 &&
      (mySeedArabic.seasons[0]?.episodes?.length || 0) <= 1);

  // Authoritative check for Arabic-script searches of FOREIGN works (e.g. "لعبة الحبار" -> Korean Squid Game, "ديكستر" -> English Dexter)
  // AND TMDB fallback for Arabic series missing season metadata on MySeed/Wikipedia (e.g. "شباب البومب 13")
  if (isArabicWork && effectiveImdbId && !mySeedArabic) {
    const findDetails = await lookupTmdbFindDetails(
      effectiveImdbId,
      wikiArabic?.detectedType || intent.mediaType
    );
    if (findDetails) {
      if (findDetails.tmdbId && !effectiveTmdbId) effectiveTmdbId = findDetails.tmdbId;
      if (findDetails.originalLanguage && findDetails.originalLanguage !== 'ar') {
        isArabicWork = false;
        subtitleLabel = intent.wantsArabicSubtitles ? 'مترجم للعربية' : 'النسخة الأصلية';
        tmdbForeignOrigLang = findDetails.originalLanguage;
        tmdbForeignOverrideTitle = findDetails.originalTitle;
        if (!intent.typeExplicit) {
          intent = { ...intent, mediaType: findDetails.isSeries ? 'series' : 'movie' };
        }
      }
    }
  } else if (
    isArabicWork &&
    mySeedIsStubOrEmpty &&
    (!wikiArabic || !effectiveTmdbId || (!wikiArabic.seasonsCount && intent.mediaType !== 'movie'))
  ) {
    const tmdbArHit = await lookupTmdbSearchFallback({
      query: searchCandidates[0],
      preferType: wikiArabic?.detectedType || elCinemaArabic?.mediaType || intent.mediaType,
      typeExplicit: Boolean(intent.typeExplicit || wikiArabic?.detectedType || elCinemaArabic?.mediaType),
      excludeSet,
      yearEstimate: intent.yearEstimate,
      allowArabicQuery: true,
    });
    if (tmdbArHit) {
      if (!effectiveTmdbId) effectiveTmdbId = tmdbArHit.tmdbId;
      if (!effectiveImdbId && tmdbArHit.imdbId) effectiveImdbId = tmdbArHit.imdbId;
      tmdbArabicPoster = tmdbArHit.posterUrl;
      tmdbArabicSynopsis = tmdbArHit.synopsis;
      tmdbArabicYear = tmdbArHit.year;
      if (tmdbArHit.originalLanguage && tmdbArHit.originalLanguage !== 'ar' && !mySeedArabic && !elCinemaArabic) {
        isArabicWork = false;
        subtitleLabel = intent.wantsArabicSubtitles ? 'مترجم للعربية' : 'النسخة الأصلية';
        tmdbForeignOrigLang = tmdbArHit.originalLanguage;
        tmdbForeignOverrideTitle = tmdbArHit.originalTitle;
        if (!intent.typeExplicit) {
          intent = { ...intent, mediaType: tmdbArHit.isSeries ? 'series' : 'movie' };
        }
      }
    }
  }

  // Fallback IMDb lookup by AniList title if anime was picked cleanly (replaces movie IMDb hit on e.g. "bleach")
  if (resolvedAnilist && !isArabicWork) {
    const anilistImdb = await lookupImdbSuggestion(
      resolvedAnilist.title,
      resolvedAnilist.format === 'MOVIE' ? 'movie' : 'anime',
      [],
      excludeSet,
      resolvedAnilist.year,
      true
    );
    if (anilistImdb && !isExcludedCandidate(excludeSet, anilistImdb.imdbId, anilistImdb.title)) {
      effectiveImdbId = anilistImdb.imdbId;
    }
  }

  // Gemini Web Search fallback for Arabic works missing structured metadata
  let geminiArabicInfo: ArabicSearchGroundingInfo | null = null;
  if (
    isArabicWork &&
    !wikiArabic &&
    !elCinemaArabic &&
    !mySeedArabic &&
    !effectiveTmdbId &&
    !imdbMatch &&
    excludeSet.size === 0
  ) {
    geminiArabicInfo = await searchArabicWorkWithGemini(
      options?.details ? `${rawQuery} (${options.details})` : rawQuery,
      intent
    );
    if (
      geminiArabicInfo?.imdbId &&
      !isExcludedCandidate(excludeSet, geminiArabicInfo.imdbId)
    ) {
      effectiveImdbId = geminiArabicInfo.imdbId;
    }
  }

  // Last-resort Dailymotion Arabic catalog fallback (e.g. rare Gulf sitcoms / old Arabic plays)
  const dmArabicFallback =
    isArabicWork && !wikiArabic && !elCinemaArabic && !mySeedArabic && !effectiveTmdbId && !geminiArabicInfo
      ? await lookupArabicDailymotionCatalogFallback({
          query: searchCandidates[0],
          preferType: intent.mediaType,
          typeExplicit: intent.typeExplicit,
          excludeSet,
        })
      : null;

  // If resolving a direct IMDb URL without explicit type, check both Cinemeta series and movie endpoints so TV shows like Dexter aren't misclassified as movies
  let preloadedCinemeta: any | null = null;
  let inferredImdbType: MediaType | null = null;
  if (intent.resolvedImdbId && !intent.typeExplicit && effectiveImdbId) {
    const [cmSeries, cmMovie] = await Promise.all([
      lookupCinemetaMeta(effectiveImdbId, false),
      lookupCinemetaMeta(effectiveImdbId, true),
    ]);
    if (cmSeries && (Array.isArray(cmSeries.videos) && cmSeries.videos.length > 0 || !cmMovie)) {
      preloadedCinemeta = cmSeries;
      inferredImdbType = 'series';
    } else if (cmMovie) {
      preloadedCinemeta = cmMovie;
      inferredImdbType = 'movie';
    }
  }

  // Determine accurate mediaType without forcing "movie" when user didn't pick one explicitly
  const detectedArabicType = !intent.typeExplicit
    ? mySeedArabic?.mediaType === 'cartoon'
      ? 'cartoon'
      : wikiArabic?.detectedType || elCinemaArabic?.mediaType || mySeedArabic?.mediaType || dmArabicFallback?.mediaType
    : undefined;

  const detectedIsMovie =
    inferredImdbType
      ? inferredImdbType === 'movie'
      : resolvedAnilist?.format === 'MOVIE'
      ? true
      : detectedArabicType
      ? detectedArabicType === 'movie'
      : wikiArabic || elCinemaArabic || mySeedArabic
      ? intent.mediaType === 'movie'
      : resolvedAnilist
      ? false
      : imdbMatch
      ? !imdbMatch.isSeries
      : (geminiArabicInfo?.mediaType || intent.mediaType) === 'movie';

  const effectiveMediaType: MediaType = resolvedAnilist
    ? resolvedAnilist.format === 'MOVIE'
      ? 'movie'
      : 'anime'
    : inferredImdbType
    ? inferredImdbType
    : tmdbForeignOrigLang
    ? intent.mediaType
    : detectedArabicType
    ? detectedArabicType
    : geminiArabicInfo?.mediaType
    ? geminiArabicInfo.mediaType
    : wikiArabic || elCinemaArabic || mySeedArabic
    ? intent.mediaType
    : detectedIsMovie
    ? 'movie'
    : intent.mediaType === 'movie'
    ? 'series'
    : intent.mediaType;

  const [cinemetaMeta, tvMazeShow, itunesMovie] = await Promise.all([
    preloadedCinemeta
      ? Promise.resolve(preloadedCinemeta)
      : effectiveImdbId
      ? lookupCinemetaMeta(effectiveImdbId, effectiveMediaType === 'movie')
      : null,
    effectiveMediaType !== 'movie' && !isArabicWork
      ? lookupTvMazeShow(
          tmdbForeignOverrideTitle ? [tmdbForeignOverrideTitle, ...searchCandidates] : searchCandidates,
          excludeSet
        )
      : null,
    effectiveMediaType === 'movie' && !effectiveImdbId
      ? lookupItunesMovie(searchCandidates[0], isArabicWork ? 'eg' : 'us', excludeSet)
      : null,
  ]);

  const cinemetaOk =
    cinemetaMeta && !isExcludedCandidate(excludeSet, cinemetaMeta.id, cinemetaMeta.name)
      ? cinemetaMeta
      : null;
  const tvMazeOk =
    tvMazeShow && !isExcludedCandidate(excludeSet, tvMazeShow.id, tvMazeShow.name)
      ? tvMazeShow
      : null;
  const itunesOk =
    itunesMovie && !isExcludedCandidate(excludeSet, itunesMovie.title) ? itunesMovie : null;

  // Hard verification: did we actually find ANY non-excluded real work?
  const foundRealRecord = Boolean(
    resolvedAnilist ||
      (imdbMatch && !isExcludedCandidate(excludeSet, imdbMatch.imdbId, imdbMatch.title)) ||
      tmdbSearchHit ||
      effectiveTmdbId ||
      wikiArabic ||
      elCinemaArabic ||
      mySeedArabic ||
      dmArabicFallback ||
      cinemetaOk ||
      tvMazeOk ||
      itunesOk ||
      geminiArabicInfo
  );

  if (!foundRealRecord) {
    throw new MediaNotFoundError();
  }

  // Resolve exact TMDB ID via TMDB /find first so corrupt Cinemeta moviedb_id never breaks streams
  const resolvedIds = await resolveTmdbId({
    imdbId: effectiveImdbId,
    mediaType: effectiveMediaType,
    malId: resolvedAnilist?.idMal ?? undefined,
    anilistId: resolvedAnilist?.id,
    knownTmdbId: effectiveTmdbId,
    cinemetaTmdbId: cinemetaOk?.moviedb_id ? String(cinemetaOk.moviedb_id) : '',
  });
  if (resolvedIds.tmdbId) effectiveTmdbId = resolvedIds.tmdbId;
  if (resolvedIds.imdbId && !effectiveImdbId) effectiveImdbId = resolvedIds.imdbId;

  const displayTitle = isArabicWork
    ? mySeedArabic?.title ||
      wikiArabic?.title ||
      elCinemaArabic?.title ||
      geminiArabicInfo?.arabicTitle ||
      dmArabicFallback?.title ||
      intent.arabicTitle ||
      rawQuery.trim()
    : tmdbForeignOverrideTitle
    ? wikiArabic?.title || intent.arabicTitle || cinemetaOk?.name || tmdbForeignOverrideTitle
    : cinemetaOk?.name ||
      resolvedAnilist?.title ||
      imdbMatch?.title ||
      tvMazeOk?.name ||
      itunesOk?.title ||
      intent.cleanTitle;

  const originalTitle = isArabicWork
    ? displayTitle
    : tmdbForeignOverrideTitle ||
      cinemetaOk?.name ||
      resolvedAnilist?.title ||
      imdbMatch?.title ||
      tvMazeOk?.name ||
      itunesOk?.title ||
      intent.cleanTitle;

  // One final check in case all titles collapsed to an excluded match
  if (isExcludedCandidate(excludeSet, effectiveImdbId, effectiveTmdbId, originalTitle, displayTitle)) {
    throw new MediaNotFoundError();
  }

  const year =
    Number(String(cinemetaOk?.releaseInfo || cinemetaOk?.year || '').slice(0, 4)) ||
    resolvedAnilist?.year ||
    mySeedArabic?.year ||
    wikiArabic?.year ||
    elCinemaArabic?.year ||
    tmdbArabicYear ||
    geminiArabicInfo?.year ||
    imdbMatch?.year ||
    (tvMazeOk?.premiered ? parseInt(String(tvMazeOk.premiered).slice(0, 4), 10) : 0) ||
    itunesOk?.year ||
    intent.yearEstimate ||
    new Date().getFullYear();

  // Verify poster image URL is HTTP 200 image (checks Wikipedia, ElCinema, AND MySeed Arabic posters!)
  const [posterUrl, backdropUrl] = await Promise.all([
    resolveVerifiedImageUrl(
      [
        isArabicWork ? mySeedArabic?.posterUrl : '',
        isArabicWork ? elCinemaArabic?.posterUrl : '',
        isArabicWork ? wikiArabic?.posterUrl : '',
        isArabicWork ? tmdbArabicPoster : '',
        resolvedAnilist?.poster,
        imdbMatch?.posterUrl,
        cinemetaOk?.poster,
        wikiArabic?.posterUrl,
        tvMazeOk?.image?.original,
        tvMazeOk?.image?.medium,
        itunesOk?.posterUrl,
      ],
      isArabicWork ? '' : originalTitle
    ),
    resolveVerifiedImageUrl([
      cinemetaOk?.background,
      resolvedAnilist?.banner,
      imdbMatch?.posterUrl,
      isArabicWork ? tmdbArabicPoster : '',
      isArabicWork ? elCinemaArabic?.posterUrl : '',
      isArabicWork ? mySeedArabic?.posterUrl : '',
    ]),
  ]);

  const logoUrl = typeof cinemetaOk?.logo === 'string' ? cinemetaOk.logo : '';

  const synopsis = isArabicWork
    ? wikiArabic?.synopsis ||
      elCinemaArabic?.synopsis ||
      mySeedArabic?.synopsis ||
      tmdbArabicSynopsis ||
      geminiArabicInfo?.synopsisArabic ||
      intent.synopsisArabic ||
      ''
    : wikiArabic?.synopsis ||
      intent.synopsisArabic ||
      cinemetaOk?.description ||
      resolvedAnilist?.synopsis ||
      itunesOk?.synopsis ||
      '';

  const rating = cinemetaOk?.imdbRating ? String(cinemetaOk.imdbRating) : '';

  const genres =
    intent.genresArabic.length > 0
      ? intent.genresArabic
      : geminiArabicInfo?.genresArabic?.length
      ? geminiArabicInfo.genresArabic
      : mySeedArabic?.genres?.length
      ? mySeedArabic.genres
      : Array.isArray(cinemetaOk?.genres) && cinemetaOk.genres.length > 0
      ? cinemetaOk.genres.slice(0, 4)
      : itunesOk?.genre
      ? [itunesOk.genre]
      : ['دراما'];

  let allSeasons: SeasonData[] = [];
  if (effectiveMediaType === 'movie') {
    const runtimeMinutes = parseInt(String(cinemetaOk?.runtime || ''), 10) || 110;
    allSeasons = [
      {
        id: 'season_1',
        seasonNumber: 1,
        title: 'الفيلم الكامل',
        year,
        episodeCount: 1,
        subtitleStatus: `أساسي · ${subtitleLabel}`,
        episodes: [
          {
            number: 1,
            title: displayTitle,
            durationSeconds: itunesOk?.durationSeconds || runtimeMinutes * 60,
            streamUrl: '',
            embedUrl: '',
            subtitleUrl: '',
            sourceType: 'video',
            airDate: String(year),
            thumbnail: posterUrl || backdropUrl,
            streamSeason: 1,
            streamEpisode: 1,
            imdbId: effectiveImdbId,
            tmdbId: effectiveTmdbId,
          },
        ],
      },
    ];
  } else if (
    isArabicWork &&
    mySeedArabic &&
    mySeedArabic.seasons.length > 0 &&
    !(
      mySeedArabic.seasons.length === 1 &&
      mySeedArabic.seasons[0].episodes.length <= 1 &&
      effectiveTmdbId
    )
  ) {
    // Use real Arabic season & episode structure from MySeed / ArabSeed (never set ep.imdbId so WatchView passes Arabic series title cleanly)
    const fallbackEpCount =
      elCinemaArabic?.episodesCount ||
      wikiArabic?.episodesCount ||
      geminiArabicInfo?.episodesCount ||
      intent.episodeCountEstimate ||
      30;
    allSeasons = mySeedArabic.seasons.map((msSeason, sIdx) => {
      const epList = msSeason.episodes;
      const isBrokenSingleStub =
        mySeedArabic.seasons.length === 1 && epList.length <= 1 && fallbackEpCount > 1;
      const count =
        !isBrokenSingleStub && epList.length > 0
          ? epList.length
          : sIdx === 0
          ? fallbackEpCount
          : Math.min(30, fallbackEpCount);
      const episodes: EpisodeItem[] = Array.from({ length: count }, (_, eIdx) => {
        const epNum = !isBrokenSingleStub && epList[eIdx]?.episodeNumber ? epList[eIdx].episodeNumber : eIdx + 1;
        return {
          number: epNum,
          title: `${displayTitle} - الحلقة ${epNum}`,
          durationSeconds: (effectiveMediaType === 'cartoon' ? 15 : 40) * 60,
          streamUrl: '',
          embedUrl: '',
          subtitleUrl: '',
          sourceType: 'video',
          airDate: String(year),
          thumbnail: posterUrl || backdropUrl,
          streamSeason: msSeason.seasonNumber,
          streamEpisode: epNum,
        };
      });
      return {
        id: `season_${msSeason.seasonNumber}`,
        seasonNumber: msSeason.seasonNumber,
        title: `الموسم ${msSeason.seasonNumber}`,
        year,
        episodeCount: episodes.length,
        subtitleStatus: subtitleLabel,
        episodes,
      };
    });
  } else if (isArabicWork && Array.isArray(cinemetaOk?.videos) && cinemetaOk.videos.length > 0) {
    allSeasons = groupCinemetaVideosBySeason(
      cinemetaOk.videos,
      '',
      effectiveTmdbId,
      effectiveMediaType,
      subtitleLabel,
      year
    );
  } else if (isArabicWork && effectiveTmdbId) {
    const tmdbArTvData = await fetchJsonSafe(
      `https://api.themoviedb.org/3/tv/${encodeURIComponent(effectiveTmdbId)}?api_key=${encodeURIComponent(TMDB_API_KEY)}`,
      3500
    );
    const tmdbArSeasons: any[] = Array.isArray(tmdbArTvData?.seasons)
      ? tmdbArTvData.seasons.filter((s: any) => Number(s?.season_number) > 0 && Number(s?.episode_count) > 0)
      : [];
    if (tmdbArSeasons.length > 0) {
      allSeasons = tmdbArSeasons.map((s: any) => {
        const sn = Number(s.season_number);
        const epCount = Math.min(120, Number(s.episode_count) || 30);
        const sYear = parseInt(String(s.air_date || '').slice(0, 4), 10) || year;
        return {
          id: `season_${sn}`,
          seasonNumber: sn,
          title: `الموسم ${sn}`,
          year: sYear,
          episodeCount: epCount,
          subtitleStatus: subtitleLabel,
          episodes: Array.from({ length: epCount }, (_, idx) => ({
            number: idx + 1,
            title: `${displayTitle} - الحلقة ${idx + 1}`,
            durationSeconds: 40 * 60,
            streamUrl: '',
            embedUrl: '',
            subtitleUrl: '',
            sourceType: 'video' as SourceType,
            airDate: String(sYear),
            thumbnail: posterUrl || backdropUrl,
            streamSeason: sn,
            streamEpisode: idx + 1,
          })),
        };
      });
    } else {
      allSeasons = buildArabicFallbackSeasons({
        title: displayTitle,
        seasonsCount: wikiArabic?.seasonsCount || intent.seasonCountEstimate || 1,
        episodesPerSeason: elCinemaArabic?.episodesCount || wikiArabic?.episodesCount || intent.episodeCountEstimate || 30,
        year,
        posterUrl: posterUrl || backdropUrl,
        subtitleLabel,
      });
    }
  } else if (isArabicWork) {
    allSeasons = buildArabicFallbackSeasons({
      title: displayTitle,
      seasonsCount:
        wikiArabic?.seasonsCount ||
        geminiArabicInfo?.seasonsCount ||
        dmArabicFallback?.seasonsCount ||
        intent.seasonCountEstimate ||
        1,
      episodesPerSeason:
        elCinemaArabic?.episodesCount ||
        wikiArabic?.episodesCount ||
        geminiArabicInfo?.episodesCount ||
        dmArabicFallback?.episodesCount ||
        intent.episodeCountEstimate ||
        30,
      year,
      posterUrl: posterUrl || backdropUrl,
      subtitleLabel,
    });
  } else if (resolvedAnilist) {
    // UNIFIED SINGLE CARD FRANCHISE: Canon seasons (1..99) + Movies (100..149) + Specials (150..199)
    allSeasons = await buildUnifiedAnimeFranchiseSeasons({
      baseAnilist: resolvedAnilist,
      cinemetaVideos: Array.isArray(cinemetaOk?.videos) ? cinemetaOk.videos : [],
      tvMazeEpisodes: Array.isArray(tvMazeOk?._embedded?.episodes)
        ? tvMazeOk._embedded.episodes
        : [],
      baseImdbId: effectiveImdbId,
      baseTmdbInfo: resolvedIds,
      subtitleLabel,
    });
  } else if (Array.isArray(cinemetaOk?.videos) && cinemetaOk.videos.length > 0) {
    allSeasons = groupCinemetaVideosBySeason(
      cinemetaOk.videos,
      effectiveImdbId,
      effectiveTmdbId,
      effectiveMediaType,
      subtitleLabel,
      year
    );
    if (Array.isArray(tvMazeOk?._embedded?.episodes) && tvMazeOk._embedded.episodes.length > 0) {
      allSeasons = mergeTvMazeEpisodesIntoSeasons(
        allSeasons,
        groupTvMazeEpisodesBySeason(
          tvMazeOk._embedded.episodes,
          effectiveImdbId,
          effectiveTmdbId,
          effectiveMediaType,
          subtitleLabel,
          year
        )
      );
    }
    // Live TMDB reconciliation: fill any newly aired seasons/episodes missing from stale Cinemeta cache
    if (effectiveTmdbId) {
      const tmdbTvData = await fetchJsonSafe(
        `https://api.themoviedb.org/3/tv/${encodeURIComponent(effectiveTmdbId)}?api_key=${encodeURIComponent(TMDB_API_KEY)}`,
        3200
      );
      const tmdbSeasons: any[] = Array.isArray(tmdbTvData?.seasons)
        ? tmdbTvData.seasons.filter((s: any) => Number(s?.season_number) > 0 && Number(s?.episode_count) > 0)
        : [];
      const lastAiredS = Number(tmdbTvData?.last_episode_to_air?.season_number) || 0;
      const lastAiredE = Number(tmdbTvData?.last_episode_to_air?.episode_number) || 0;
      const todayIso = new Date().toISOString().slice(0, 10);
      for (const ts of tmdbSeasons) {
        const sn = Number(ts.season_number);
        const rawCount = Math.min(100, Number(ts.episode_count) || 0);
        if (rawCount <= 0) continue;
        if (ts.air_date && String(ts.air_date) > todayIso) continue;
        const airedCap =
          lastAiredS > 0 && sn === lastAiredS && lastAiredE > 0
            ? Math.min(rawCount, lastAiredE)
            : lastAiredS > 0 && sn > lastAiredS
            ? 0
            : rawCount;
        if (airedCap <= 0) continue;

        const existing = allSeasons.find((s) => s.seasonNumber === sn);
        const sYear = parseInt(String(ts.air_date || '').slice(0, 4), 10) || year;
        if (!existing) {
          allSeasons.push({
            id: `season_${sn}`,
            seasonNumber: sn,
            title: `الموسم ${sn}`,
            year: sYear,
            episodeCount: airedCap,
            subtitleStatus: `أساسي · ${subtitleLabel}`,
            episodes: Array.from({ length: airedCap }, (_, idx) => ({
              number: idx + 1,
              title: `الحلقة ${idx + 1}`,
              durationSeconds: 42 * 60,
              streamUrl: '',
              embedUrl: '',
              subtitleUrl: '',
              sourceType: 'video' as SourceType,
              airDate: String(sYear),
              streamSeason: sn,
              streamEpisode: idx + 1,
              imdbId: effectiveImdbId,
              tmdbId: effectiveTmdbId,
            })),
          });
        } else {
          const haveNums = new Set(existing.episodes.map((e) => e.number));
          for (let ep = 1; ep <= airedCap; ep++) {
            if (!haveNums.has(ep)) {
              existing.episodes.push({
                number: ep,
                title: `الحلقة ${ep}`,
                durationSeconds: 42 * 60,
                streamUrl: '',
                embedUrl: '',
                subtitleUrl: '',
                sourceType: 'video' as SourceType,
                airDate: String(sYear),
                streamSeason: sn,
                streamEpisode: ep,
                imdbId: effectiveImdbId,
                tmdbId: effectiveTmdbId,
              });
            }
          }
          existing.episodes.sort((a, b) => a.number - b.number);
          existing.episodeCount = existing.episodes.length;
        }
      }
      allSeasons.sort((a, b) => a.seasonNumber - b.seasonNumber);
    }
  } else if (Array.isArray(tvMazeOk?._embedded?.episodes) && tvMazeOk._embedded.episodes.length > 0) {
    allSeasons = groupTvMazeEpisodesBySeason(
      tvMazeOk._embedded.episodes,
      effectiveImdbId,
      effectiveTmdbId,
      effectiveMediaType,
      subtitleLabel,
      year
    );
  } else if (effectiveTmdbId) {
    const tmdbTvData = await fetchJsonSafe(
      `https://api.themoviedb.org/3/tv/${encodeURIComponent(effectiveTmdbId)}?api_key=${encodeURIComponent(TMDB_API_KEY)}`,
      3800
    );
    const tmdbSeasons: any[] = Array.isArray(tmdbTvData?.seasons)
      ? tmdbTvData.seasons.filter((s: any) => Number(s?.season_number) > 0 && Number(s?.episode_count) > 0)
      : [];
    if (tmdbSeasons.length > 0) {
      allSeasons = tmdbSeasons.map((s: any) => {
        const sn = Number(s.season_number);
        const epCount = Math.min(100, Number(s.episode_count) || 10);
        const sYear = parseInt(String(s.air_date || '').slice(0, 4), 10) || year;
        return {
          id: `season_${sn}`,
          seasonNumber: sn,
          title: `الموسم ${sn}`,
          year: sYear,
          episodeCount: epCount,
          subtitleStatus: `أساسي · ${subtitleLabel}`,
          episodes: Array.from({ length: epCount }, (_, idx) => ({
            number: idx + 1,
            title: `الحلقة ${idx + 1}`,
            durationSeconds: 42 * 60,
            streamUrl: '',
            embedUrl: '',
            subtitleUrl: '',
            sourceType: 'video' as SourceType,
            airDate: String(sYear),
            streamSeason: sn,
            streamEpisode: idx + 1,
            imdbId: effectiveImdbId,
            tmdbId: effectiveTmdbId,
          })),
        };
      });
    } else {
      const estEps = intent.episodeCountEstimate || 12;
      allSeasons = [
        {
          id: 'season_1',
          seasonNumber: 1,
          title: 'الموسم 1',
          year,
          episodeCount: Math.min(100, estEps),
          subtitleStatus: `أساسي · ${subtitleLabel}`,
          episodes: Array.from({ length: Math.min(100, estEps) }, (_, idx) => ({
            number: idx + 1,
            title: `الحلقة ${idx + 1}`,
            durationSeconds: 42 * 60,
            streamUrl: '',
            embedUrl: '',
            subtitleUrl: '',
            sourceType: 'video',
            airDate: String(year),
            streamSeason: 1,
            streamEpisode: idx + 1,
            imdbId: effectiveImdbId,
            tmdbId: effectiveTmdbId,
          })),
        },
      ];
    }
  } else {
    const estEps = intent.episodeCountEstimate || 12;
    allSeasons = [
      {
        id: 'season_1',
        seasonNumber: 1,
        title: 'الموسم 1',
        year,
        episodeCount: Math.min(100, estEps),
        subtitleStatus: `أساسي · ${subtitleLabel}`,
        episodes: Array.from({ length: Math.min(100, estEps) }, (_, idx) => ({
          number: idx + 1,
          title: `الحلقة ${idx + 1}`,
          durationSeconds: 42 * 60,
          streamUrl: '',
          embedUrl: '',
          subtitleUrl: '',
          sourceType: 'video',
          airDate: String(year),
          streamSeason: 1,
          streamEpisode: idx + 1,
          imdbId: effectiveImdbId,
          tmdbId: effectiveTmdbId,
        })),
      },
    ];
  }

  const totalEpisodesAll = allSeasons.reduce((acc, s) => acc + s.episodes.length, 0);
  const totalSeasonsAll = allSeasons.length;

  let seasonsToReturn = allSeasons;
  let hasMoreSeasons = false;
  let remainingSeasonsCount = 0;

  // For regular TV series (non-unified-anime), respect explicit season filter if user requested e.g. "Season 1" of a 10-season show
  if (
    !resolvedAnilist &&
    effectiveMediaType !== 'movie' &&
    allSeasons.length > 1 &&
    intent.requestedSeason &&
    intent.requestedSeason > 0
  ) {
    const matched = allSeasons.filter(
      (s) => s.seasonNumber === intent.requestedSeason || s.seasonNumber >= 100
    );
    if (matched.length > 0 && matched.length < allSeasons.length) {
      seasonsToReturn = matched;
      hasMoreSeasons = true;
      remainingSeasonsCount = allSeasons.length - matched.length;
    }
  }

  const firstEp = seasonsToReturn[0]?.episodes[0];
  const initialWebSources = buildVerifiedEmbedServers(
    firstEp?.imdbId || effectiveImdbId,
    effectiveMediaType,
    firstEp?.streamSeason || seasonsToReturn[0]?.seasonNumber || 1,
    firstEp?.streamEpisode || firstEp?.number || 1,
    subtitleLabel,
    firstEp?.tmdbId || effectiveTmdbId,
    isArabicWork
  );

  const inferredOrigLang = isArabicWork
    ? 'ar'
    : resolvedAnilist
    ? 'ja'
    : tmdbForeignOrigLang ||
      (intent.originalLanguage && intent.originalLanguage !== 'ar' ? intent.originalLanguage : '') ||
      normalizeIsoLangCode(String(cinemetaOk?.language || tvMazeOk?.language || ''));

  return {
    title: displayTitle,
    originalTitle,
    mediaType: effectiveMediaType,
    year,
    totalEpisodes: totalEpisodesAll,
    totalSeasons: totalSeasonsAll,
    requestedSeason: intent.requestedSeason,
    hasMoreSeasons,
    remainingSeasonsCount,
    subtitleLanguage: subtitleLabel,
    posterUrl,
    backdropUrl,
    logoUrl,
    synopsis,
    rating,
    genres,
    externalId:
      effectiveImdbId ||
      (effectiveTmdbId ? `tmdb_${effectiveTmdbId}` : '') ||
      (resolvedAnilist?.id ? `anilist_${resolvedAnilist.id}` : '') ||
      `nyxo_${Date.now()}`,
    imdbId: effectiveImdbId,
    tmdbId: effectiveTmdbId,
    isArabicOrigin: isArabicWork,
    originalLanguage: inferredOrigLang && inferredOrigLang !== 'und' ? inferredOrigLang : undefined,
    provider: isArabicWork
      ? 'المحتوى العربي · NYXO'
      : cinemetaOk
      ? 'Cinemeta'
      : resolvedAnilist
      ? 'AniList'
      : 'NYXO Discovery',
    seasons: seasonsToReturn,
    webSources: initialWebSources,
    relatedWorks: [],
  };
}

function mergeTvMazeEpisodesIntoSeasons(
  baseSeasons: SeasonData[],
  extraSeasons: SeasonData[]
): SeasonData[] {
  if (extraSeasons.length === 0) return baseSeasons;
  const bySeason = new Map<number, SeasonData>();
  for (const s of baseSeasons) {
    bySeason.set(s.seasonNumber, {
      ...s,
      episodes: [...s.episodes],
    });
  }
  for (const ex of extraSeasons) {
    if (ex.seasonNumber >= 100) continue;
    const target = bySeason.get(ex.seasonNumber);
    if (!target) {
      bySeason.set(ex.seasonNumber, ex);
      continue;
    }
    const existingNums = new Set(target.episodes.map((ep) => ep.number));
    let added = false;
    for (const ep of ex.episodes) {
      if (!existingNums.has(ep.number)) {
        target.episodes.push(ep);
        existingNums.add(ep.number);
        added = true;
      }
    }
    if (added) {
      target.episodes.sort((a, b) => a.number - b.number);
      target.episodeCount = target.episodes.length;
    }
  }
  return Array.from(bySeason.values()).sort((a, b) => a.seasonNumber - b.seasonNumber);
}

const seasonsResponseCache = new Map<string, { value: SeasonData[]; expiresAt: number }>();
const seasonsInFlight = new Map<string, Promise<SeasonData[]>>();

export async function fetchRemainingSeasons(params: {
  title: string;
  mediaType: MediaType;
  imdbId: string;
  tmdbId?: string;
  existingSeasonNumbers: number[];
  subtitleLanguage: string;
  includeExisting?: boolean;
}): Promise<SeasonData[]> {
  const exclKey = [...params.existingSeasonNumbers].sort((a, b) => a - b).join(',');
  const cacheKey = `${params.title.trim().toLowerCase()}::${params.mediaType}::${params.imdbId}::${params.tmdbId || ''}::${exclKey}::${Boolean(params.includeExisting)}::${params.subtitleLanguage}`;
  const cached = seasonsResponseCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }
  const existingFlight = seasonsInFlight.get(cacheKey);
  if (existingFlight) {
    return existingFlight;
  }
  const workPromise = _fetchRemainingSeasonsImpl(params).then((res) => {
    setBoundedMap(seasonsResponseCache, cacheKey, { value: res, expiresAt: Date.now() + 15 * 60_000 }, 180);
    return res;
  });
  seasonsInFlight.set(cacheKey, workPromise);
  try {
    return await workPromise;
  } finally {
    seasonsInFlight.delete(cacheKey);
  }
}

async function _fetchRemainingSeasonsImpl(params: {
  title: string;
  mediaType: MediaType;
  imdbId: string;
  tmdbId?: string;
  existingSeasonNumbers: number[];
  subtitleLanguage: string;
  includeExisting?: boolean;
}): Promise<SeasonData[]> {
  const { title, mediaType, imdbId, existingSeasonNumbers, subtitleLanguage, includeExisting } = params;

  // Handle multi-season Arabic series via MySeed catalog before falling back to Cinemeta/TVMaze
  const explicitArabicOrig =
    /النسخة الأصلية\s*\(\s*عربي\s*\)|عربي\s*أصلي|Original\s*\(\s*Arabic\s*\)/i.test(
      subtitleLanguage || ''
    );
  if (explicitArabicOrig || (!imdbId && !params.tmdbId && hasArabicScript(title))) {
    const ms = await lookupMySeedArabicCatalog({
      queries: [title],
      preferType: mediaType,
      typeExplicit: true,
      fetchAllSeasonCounts: true,
    });
    if (ms && ms.seasons.length > 0) {
      return ms.seasons
        .filter((s) => includeExisting || !existingSeasonNumbers.includes(s.seasonNumber))
        .map((s) => {
          const count = s.episodes.length > 0 ? s.episodes.length : 30;
          const episodes: EpisodeItem[] = Array.from({ length: count }, (_, idx) => {
            const epNum = s.episodes[idx]?.episodeNumber || idx + 1;
            return {
              number: epNum,
              title: `${title} - الحلقة ${epNum}`,
              durationSeconds: 40 * 60,
              streamUrl: '',
              embedUrl: '',
              subtitleUrl: '',
              sourceType: 'video',
              airDate: String(ms.year || 2020),
              thumbnail: ms.posterUrl,
              streamSeason: s.seasonNumber,
              streamEpisode: epNum,
            };
          });
          return {
            id: `season_${s.seasonNumber}`,
            seasonNumber: s.seasonNumber,
            title: `الموسم ${s.seasonNumber}`,
            year: ms.year || 2020,
            episodeCount: episodes.length,
            subtitleStatus: subtitleLanguage,
            episodes,
          };
        });
    }
  }

  const resolved = await resolveTmdbId({ imdbId, mediaType });
  const tmdbId = params.tmdbId || resolved.tmdbId;

  const [cinemeta, tvMaze] = await Promise.all([
    imdbId ? lookupCinemetaMeta(imdbId, false) : Promise.resolve(null),
    lookupTvMazeShow([title]),
  ]);

  let allSeasons: SeasonData[] = [];
  if (Array.isArray(cinemeta?.videos) && cinemeta.videos.length > 0) {
    allSeasons = groupCinemetaVideosBySeason(
      cinemeta.videos,
      imdbId,
      tmdbId,
      mediaType,
      subtitleLanguage,
      2020
    );
  }
  if (Array.isArray(tvMaze?._embedded?.episodes) && tvMaze._embedded.episodes.length > 0) {
    const tvSeasons = groupTvMazeEpisodesBySeason(
      tvMaze._embedded.episodes,
      imdbId,
      tmdbId,
      mediaType,
      subtitleLanguage,
      2020
    );
    allSeasons =
      allSeasons.length > 0
        ? mergeTvMazeEpisodesIntoSeasons(allSeasons, tvSeasons)
        : tvSeasons;
  }

  return includeExisting
    ? allSeasons
    : allSeasons.filter((s) => !existingSeasonNumbers.includes(s.seasonNumber));
}

export async function discoverBestBackupServers(): Promise<WebSourceLink[]> {
  return [];
}

interface ExtractedStreamCandidate {
  label: string;
  rawUrl: string;
}

const ISO_LANG_MAP: Record<string, string> = {
  en: 'en', eng: 'en', english: 'en',
  ja: 'ja', jpn: 'ja', jap: 'ja', japanese: 'ja',
  ar: 'ar', ara: 'ar', arabic: 'ar',
  hi: 'hi', hin: 'hi', hindi: 'hi',
  ta: 'ta', tam: 'ta', tamil: 'ta',
  te: 'te', tel: 'te', telugu: 'te',
  ml: 'ml', mal: 'ml', malayalam: 'ml',
  kn: 'kn', kan: 'kn', kannada: 'kn',
  bn: 'bn', ben: 'bn', bengali: 'bn',
  mr: 'mr', mar: 'mr', marathi: 'mr',
  pa: 'pa', pan: 'pa', punjabi: 'pa',
  gu: 'gu', guj: 'gu', gujarati: 'gu',
  ur: 'ur', urd: 'ur', urdu: 'ur',
  es: 'es', spa: 'es', spanish: 'es',
  fr: 'fr', fre: 'fr', fra: 'fr', french: 'fr',
  de: 'de', ger: 'de', deu: 'de', german: 'de',
  it: 'it', ita: 'it', italian: 'it',
  pt: 'pt', por: 'pt', portuguese: 'pt',
  ru: 'ru', rus: 'ru', russian: 'ru',
  tr: 'tr', tur: 'tr', turkish: 'tr',
  ko: 'ko', kor: 'ko', korean: 'ko',
  zh: 'zh', zho: 'zh', chi: 'zh', chinese: 'zh', mandarin: 'zh', yue: 'zh', cantonese: 'zh',
  pl: 'pl', pol: 'pl', polish: 'pl',
  th: 'th', tha: 'th', thai: 'th',
  id: 'id', ind: 'id', indonesian: 'id',
  vi: 'vi', vie: 'vi', vietnamese: 'vi',
  uk: 'uk', ukr: 'uk', ukrainian: 'uk',
  nl: 'nl', nld: 'nl', dut: 'nl', dutch: 'nl',
  sv: 'sv', swe: 'sv', swedish: 'sv',
  da: 'da', dan: 'da', danish: 'da',
  no: 'no', nor: 'no', nob: 'no', nno: 'no', norwegian: 'no',
  fi: 'fi', fin: 'fi', finnish: 'fi',
  is: 'is', isl: 'is', ice: 'is', icelandic: 'is',
  el: 'el', ell: 'el', gre: 'el', greek: 'el',
  ro: 'ro', ron: 'ro', rum: 'ro', romanian: 'ro',
  cs: 'cs', ces: 'cs', cze: 'cs', czech: 'cs',
  hu: 'hu', hun: 'hu', hungarian: 'hu',
  bg: 'bg', bul: 'bg', bulgarian: 'bg',
  sr: 'sr', srp: 'sr', serbian: 'sr',
  hr: 'hr', hrv: 'hr', croatian: 'hr',
  sk: 'sk', slk: 'sk', slo: 'sk', slovak: 'sk',
  sl: 'sl', slv: 'sl', slovenian: 'sl',
  tl: 'tl', fil: 'tl', tgl: 'tl', filipino: 'tl', tagalog: 'tl',
  ms: 'ms', msa: 'ms', may: 'ms', zsm: 'ms', malay: 'ms',
  fa: 'fa', fas: 'fa', per: 'fa', persian: 'fa', farsi: 'fa',
  he: 'he', heb: 'he', iw: 'he', hebrew: 'he',
  ka: 'ka', kat: 'ka', geo: 'ka', georgian: 'ka',
  az: 'az', aze: 'az', azerbaijani: 'az',
  kk: 'kk', kaz: 'kk', kazakh: 'kk',
  uz: 'uz', uzb: 'uz', uzbek: 'uz',
  et: 'et', est: 'et', estonian: 'et',
  lv: 'lv', lav: 'lv', latvian: 'lv',
  lt: 'lt', lit: 'lt', lithuanian: 'lt',
  ca: 'ca', cat: 'ca', catalan: 'ca',
  af: 'af', afr: 'af', afrikaans: 'af',
  sw: 'sw', swa: 'sw', swahili: 'sw',
  km: 'km', khm: 'km', khmer: 'km',
  lo: 'lo', lao: 'lo',
  my: 'my', mya: 'my', bur: 'my', burmese: 'my',
  ne: 'ne', nep: 'ne', nepali: 'ne',
  si: 'si', sin: 'si', sinhala: 'si',
  am: 'am', amh: 'am', amharic: 'am',
};

const BLOCKED_DUB_LANGS = new Set([
  'hi', 'ta', 'te', 'ml', 'kn', 'bn', 'mr', 'pa', 'gu', 'ur',
  'es', 'fr', 'de', 'it', 'pt', 'ru', 'tr', 'pl', 'th', 'id', 'vi', 'uk', 'nl',
  'sv', 'da', 'no', 'fi', 'el', 'ro', 'cs', 'hu', 'bg', 'tl', 'ms', 'fa', 'he',
]);

function normalizeIsoLangCode(raw: string | undefined | null): string {
  if (!raw) return 'und';
  const cleaned = String(raw).toLowerCase().split(/[,/;(\s-]+/)[0]?.trim() || '';
  if (!cleaned || cleaned === 'und' || cleaned === 'unknown') return 'und';
  return ISO_LANG_MAP[cleaned] || (cleaned.length <= 3 ? cleaned : 'und');
}

const origLangCache = new Map<string, { lang: string; expiresAt: number }>();

async function resolveExpectedOriginalLanguage(params: {
  explicitLang?: string;
  mediaType: MediaType;
  imdbId: string;
  tmdbId?: string;
}): Promise<string> {
  const { explicitLang, mediaType, imdbId, tmdbId = '' } = params;
  if (explicitLang) {
    const norm = normalizeIsoLangCode(explicitLang);
    if (norm !== 'und') return norm;
  }
  if (mediaType === 'anime') return 'ja';

  const cleanImdb = imdbId.trim();
  const cleanTmdb = tmdbId.trim();
  const cacheKey = cleanImdb.startsWith('tt')
    ? cleanImdb
    : cleanTmdb
    ? `tmdb:${mediaType === 'movie' ? 'movie' : 'tv'}:${cleanTmdb}`
    : '';
  if (cacheKey) {
    const cached = origLangCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.lang;
    }
  }

  let resolved = '';
  if (cleanImdb.startsWith('tt')) {
    const meta = await lookupCinemetaMeta(cleanImdb, mediaType === 'movie');
    const cmNorm = normalizeIsoLangCode(String(meta?.language || ''));
    if (cmNorm !== 'und') resolved = cmNorm;

    if (!resolved) {
      const tmdbFind = await lookupTmdbFindDetails(cleanImdb, mediaType);
      const tfNorm = normalizeIsoLangCode(tmdbFind?.originalLanguage);
      if (tfNorm !== 'und') resolved = tfNorm;
    }
  }

  if (!resolved && cleanTmdb && /^\d+$/.test(cleanTmdb)) {
    const ep = mediaType === 'movie' ? 'movie' : 'tv';
    const data = await fetchJsonSafe(
      `https://api.themoviedb.org/3/${ep}/${encodeURIComponent(cleanTmdb)}?api_key=${encodeURIComponent(TMDB_API_KEY)}`,
      3200
    );
    const tdNorm = normalizeIsoLangCode(String(data?.original_language || ''));
    if (tdNorm !== 'und') resolved = tdNorm;
  }

  if (cacheKey) {
    setBoundedMap(
      origLangCache,
      cacheKey,
      { lang: resolved, expiresAt: Date.now() + (resolved ? 30 : 5) * 60_000 },
      500
    );
  }
  return resolved;
}

function stripSpoofedImageHeaderForProbe(buf: Buffer): Buffer {
  if (buf.length < 32) return buf;
  const isFakePng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  const isFakeWebp = buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46;
  const isFakeGif = buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38;
  const isFakeJpg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (!isFakePng && !isFakeWebp && !isFakeGif && !isFakeJpg) return buf;

  const scanLimit = Math.min(buf.length - 189, 2048);
  for (let i = 8; i < scanLimit; i++) {
    if (buf[i] === 0x47 && buf[i + 188] === 0x47) {
      if (i + 376 >= buf.length || buf[i + 376] === 0x47) {
        return buf.subarray(i);
      }
    }
  }
  for (let i = 8; i < Math.min(buf.length - 8, 1024); i++) {
    const box = buf.subarray(i + 4, i + 8).toString('ascii');
    if (box === 'ftyp' || box === 'moof' || box === 'styp') {
      return buf.subarray(i);
    }
  }
  return buf;
}

function hasValidVideoSegmentMagic(cleaned: Buffer): boolean {
  if (cleaned.length < 1024) return false;
  if (cleaned[0] === 0x47 && (cleaned.length <= 188 || cleaned[188] === 0x47)) {
    return true;
  }
  if (cleaned.length >= 16) {
    const box = cleaned.subarray(4, 8).toString('ascii');
    if (box === 'ftyp' || box === 'moof' || box === 'styp' || box === 'sidx') {
      return true;
    }
  }
  return false;
}

function probeBufferAudioAndVideo(buf: Buffer): {
  audioLangs: string[];
  videoWidth: number;
  videoHeight: number;
  videoCodec: string;
  durationSeconds: number;
} {
  if (buf.length < 256) {
    return { audioLangs: [], videoWidth: 0, videoHeight: 0, videoCodec: '', durationSeconds: 0 };
  }
  try {
    const cleaned = stripSpoofedImageHeaderForProbe(buf);
    const out = spawnSync(
      'ffprobe',
      ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', '-i', 'pipe:0'],
      { input: cleaned, timeout: 3500 }
    );
    if (out.status !== 0 || !out.stdout?.length) {
      return { audioLangs: [], videoWidth: 0, videoHeight: 0, videoCodec: '', durationSeconds: 0 };
    }
    const parsed = JSON.parse(out.stdout.toString('utf8'));
    const streams: any[] = Array.isArray(parsed?.streams) ? parsed.streams : [];
    const audioLangs: string[] = [];
    let videoWidth = 0;
    let videoHeight = 0;
    let videoCodec = '';
    for (const s of streams) {
      if (s?.codec_type === 'audio') {
        audioLangs.push(normalizeIsoLangCode(s?.tags?.language));
      } else if (s?.codec_type === 'video' && !videoHeight) {
        videoWidth = Number(s?.width) || 0;
        videoHeight = Number(s?.height) || 0;
        videoCodec = String(s?.codec_name || '').toLowerCase();
      }
    }
    const durationSeconds = Number(parsed?.format?.duration) || 0;
    return { audioLangs, videoWidth, videoHeight, videoCodec, durationSeconds };
  } catch {
    return { audioLangs: [], videoWidth: 0, videoHeight: 0, videoCodec: '', durationSeconds: 0 };
  }
}

function sumM3u8DurationSeconds(playlistText: string): number {
  let total = 0;
  const matches = playlistText.matchAll(/#EXTINF:\s*([\d.]+)/gi);
  for (const m of matches) {
    total += parseFloat(m[1]) || 0;
  }
  return total;
}

function isDurationMismatchedForEpisode(mediaType: MediaType, durationSeconds: number): boolean {
  if (!durationSeconds || durationSeconds <= 0) return false;
  // Reject feature-length live-action movies (e.g. Bleach 2018 at 6521s / 108m) returned for an anime TV episode
  if (mediaType === 'anime' && durationSeconds > 3900) return true;
  if (mediaType === 'cartoon' && durationSeconds > 4500) return true;
  return false;
}

interface ExpectedMovieMeta {
  titles: string[];
  year: number;
  runtimeSeconds: number;
}

const movieMetaCache = new Map<string, { meta: ExpectedMovieMeta | null; expiresAt: number }>();

const GENERIC_STREAM_LABEL_RE =
  /^(?:server|srv|source|backup|auto|hd|fhd|uhd|4k|sd|cam|hdcam|hls|mp4|m3u8|sub|subbed|dub|dubbed|eng|english|french|spanish|hindi|arabic|german|italian|portuguese|russian|turkish|japanese|original|default|main|primary|vip|fast|direct|vidlink|flixhq|vidzee|vidnest|hollymoviehd|rogflix|yflix|ophim|primesrc|allmovies|voe|stream|player|track|audio|lang|multi|dual|\d{3,4}p|\d+k|v\d+)[\s\d._:-]*$/i;

const STREAM_NOISE_TOKENS = new Set([
  '1080p', '720p', '480p', '360p', '240p', '2160p', '4k', 'uhd', 'fhd', 'hd', 'sd',
  'cam', 'hdcam', 'camrip', 'hdts', 'ts', 'tc', 'telecine', 'telesync', 'screener',
  'web', 'dl', 'webdl', 'webrip', 'bluray', 'brrip', 'hdrip', 'dvdrip', 'remux',
  'x264', 'x265', 'h264', 'h265', 'hevc', 'avc', 'av1', 'aac', 'ac3', 'eac3', 'dts',
  'hls', 'mp4', 'mkv', 'm3u8', 'sub', 'subbed', 'dub', 'dubbed', 'multi', 'dual',
  'audio', 'lang', 'eng', 'english', 'french', 'spanish', 'hindi', 'arabic', 'german',
  'italian', 'portuguese', 'russian', 'turkish', 'japanese', 'jpn', 'original', 'orig',
  'server', 'source', 'backup', 'primary', 'main', 'auto', 'default', 'fast', 'vip',
  'stream', 'player', 'vidlink', 'flixhq', 'vidzee', 'vidnest', 'hollymoviehd',
  'rogflix', 'yflix', 'ophim', 'primesrc', 'allmovies', 'voe', 's1', 's2', 's3', 's4',
]);

function extractCleanMovieTitleTokens(raw: string): string[] {
  return tokenizeTitleWords(
    raw
      .replace(/\.(?:mp4|mkv|avi|m3u8|webm)\b/gi, ' ')
      .replace(/\b(?:19|20)\d{2}\b/g, ' ')
      .replace(/[._-]+/g, ' ')
  ).filter((tok) => !STREAM_NOISE_TOKENS.has(tok) && !/^\d+$/.test(tok));
}

export function isMoviePayloadMismatched(
  rawTitle: string | undefined | null,
  rawYear: string | number | undefined | null,
  expectedMeta?: ExpectedMovieMeta | null
): boolean {
  if (!expectedMeta) return false;

  if (rawYear !== undefined && rawYear !== null && rawYear !== '' && expectedMeta.year > 1900) {
    const yearMatch = String(rawYear).match(/\b((?:19|20)\d{2})\b/);
    if (yearMatch) {
      const candYear = parseInt(yearMatch[1], 10);
      if (candYear > 1900 && Math.abs(candYear - expectedMeta.year) > 2) {
        return true;
      }
    }
  }

  const trimmedTitle = String(rawTitle || '').trim();
  if (!trimmedTitle || trimmedTitle.length < 3 || GENERIC_STREAM_LABEL_RE.test(trimmedTitle)) {
    return false;
  }
  const candTokens = extractCleanMovieTitleTokens(trimmedTitle);
  if (candTokens.length < 2) return false;

  const expectedTokenSets = expectedMeta.titles
    .map((t) => extractCleanMovieTitleTokens(t))
    .filter((toks) => toks.length >= 2);
  if (expectedTokenSets.length === 0) return false;

  const candNorm = candTokens.join(' ');
  for (const expTokens of expectedTokenSets) {
    const expNorm = expTokens.join(' ');
    if (candNorm.includes(expNorm) || expNorm.includes(candNorm)) return false;
    const expSet = new Set(expTokens);
    const hasOverlap = candTokens.some((tok) => expSet.has(tok));
    if (hasOverlap) return false;
  }
  return true;
}

export function evaluateMovieDuration(
  actualDurationSeconds: number,
  expectedRuntimeSeconds: number,
  isCompleteVod: boolean
): { allowed: boolean; mismatchWarning: boolean } {
  if (!expectedRuntimeSeconds || expectedRuntimeSeconds < 2400) {
    return { allowed: true, mismatchWarning: false };
  }
  if (!actualDurationSeconds || actualDurationSeconds <= 0) {
    return { allowed: true, mismatchWarning: false };
  }
  if (!isCompleteVod && actualDurationSeconds < expectedRuntimeSeconds * 0.75) {
    return { allowed: true, mismatchWarning: false };
  }
  // Reject obvious trailers/samples/clips returned instead of a feature film
  if (actualDurationSeconds < 600) {
    return { allowed: false, mismatchWarning: true };
  }
  const ratio = actualDurationSeconds / expectedRuntimeSeconds;
  if (ratio < 0.75 || ratio > 1.3) {
    return { allowed: false, mismatchWarning: true };
  }
  if (ratio < 0.88 || ratio > 1.15) {
    return { allowed: true, mismatchWarning: true };
  }
  return { allowed: true, mismatchWarning: false };
}

async function resolveExpectedMovieMeta(params: {
  mediaType: MediaType;
  imdbId: string;
  tmdbId: string;
  title: string;
}): Promise<ExpectedMovieMeta | null> {
  if (params.mediaType !== 'movie') return null;
  const cleanImdb = params.imdbId.trim();
  const cleanTmdb = params.tmdbId.trim();
  const cacheKey = cleanImdb.startsWith('tt')
    ? `m:${cleanImdb}`
    : cleanTmdb
    ? `m:tmdb:${cleanTmdb}`
    : '';
  if (!cacheKey) return null;

  const cached = movieMetaCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.meta;
  }

  const titles: string[] = [];
  if (params.title.trim()) titles.push(params.title.trim());
  let year = 0;
  let runtimeSeconds = 0;

  if (cleanTmdb && /^\d+$/.test(cleanTmdb)) {
    const tmdbData = await fetchJsonSafe(
      `https://api.themoviedb.org/3/movie/${encodeURIComponent(cleanTmdb)}?api_key=${encodeURIComponent(TMDB_API_KEY)}`,
      3200
    );
    if (tmdbData) {
      if (typeof tmdbData.title === 'string' && tmdbData.title.trim()) titles.push(tmdbData.title.trim());
      if (typeof tmdbData.original_title === 'string' && tmdbData.original_title.trim()) {
        titles.push(tmdbData.original_title.trim());
      }
      const y = parseInt(String(tmdbData.release_date || '').slice(0, 4), 10);
      if (y > 1900) year = y;
      const rt = Number(tmdbData.runtime);
      if (rt > 0) runtimeSeconds = Math.round(rt * 60);
    }
  }

  if (cleanImdb.startsWith('tt') && (!runtimeSeconds || !year || titles.length < 2)) {
    const cm = await lookupCinemetaMeta(cleanImdb, true);
    if (cm) {
      if (typeof cm.name === 'string' && cm.name.trim()) titles.push(cm.name.trim());
      if (!year) {
        const y = parseInt(String(cm.releaseInfo || cm.year || '').slice(0, 4), 10);
        if (y > 1900) year = y;
      }
      if (!runtimeSeconds) {
        const rtMin = parseInt(String(cm.runtime || ''), 10);
        if (rtMin > 0) runtimeSeconds = rtMin * 60;
      }
    }
  }

  const uniqueTitles = Array.from(new Set(titles));
  const meta: ExpectedMovieMeta | null =
    uniqueTitles.length > 0 || year > 0 || runtimeSeconds > 0
      ? { titles: uniqueTitles, year, runtimeSeconds }
      : null;

  setBoundedMap(
    movieMetaCache,
    cacheKey,
    { meta, expiresAt: Date.now() + (meta ? 30 : 5) * 60_000 },
    400
  );
  return meta;
}

export function evaluateStreamLanguage(
  audioLangs: string[],
  expectedOrigLang: string
): { allowed: boolean; langScore: number; dubLang?: string } {
  if (audioLangs.length === 0) {
    return { allowed: true, langScore: 0 };
  }

  const primary = audioLangs[0];
  const explicit = audioLangs.filter((l) => l !== 'und');

  // Best case: primary audio matches the work's original language
  if (expectedOrigLang && primary === expectedOrigLang && audioLangs.length === 1) {
    return { allowed: true, langScore: 30 };
  }
  if (expectedOrigLang && primary === expectedOrigLang) {
    return { allowed: true, langScore: 22 };
  }

  // Multi-audio containing the original language as a secondary track — keep it ranked above dubs!
  if (expectedOrigLang && explicit.includes(expectedOrigLang)) {
    return { allowed: true, langScore: 18 };
  }

  if (primary === 'und' && audioLangs.length === 1) {
    return { allowed: true, langScore: 15 };
  }

  // Clean undetermined audio with secondary tracks (keep everything available for the user)
  if (primary === 'und') {
    const hasSecondaryIndianDub = audioLangs.some(
      (l) => (l === 'hi' || l === 'ta' || l === 'te') && l !== expectedOrigLang
    );
    return { allowed: true, langScore: hasSecondaryIndianDub ? 2 : 8 };
  }

  // English dub fallback when original language isn't English — always allow even in dual-audio releases
  if (expectedOrigLang && primary === 'en' && primary !== expectedOrigLang) {
    return { allowed: true, langScore: -10, dubLang: 'en' };
  }

  // Other-language dub (French, Spanish, Hindi, German, etc.) — KEEP as labeled bottom-tier fallback instead of deleting!
  if (expectedOrigLang && primary !== expectedOrigLang) {
    return { allowed: true, langScore: -50, dubLang: primary };
  }

  const hasSecondaryIndianDub = audioLangs.some(
    (l) => (l === 'hi' || l === 'ta' || l === 'te') && l !== expectedOrigLang
  );
  return { allowed: true, langScore: hasSecondaryIndianDub ? 2 : 8 };
}

function detectCandidateLanguageHint(
  rawText: string | undefined | null,
  expectedOrigLang: string
): { action: 'block' | 'dub' | 'orig' | 'neutral'; dubLang?: string } {
  const txt = String(rawText || '').trim();
  if (!txt) return { action: 'neutral' };
  const lower = txt.toLowerCase();

  // Check explicit sub/original markers
  const saysOriginal = /\b(?:original|orig|sub|subbed|raw|japanese|jpn|ja)\b/i.test(lower);
  const saysDub = /\b(?:dub|dubbed|vf|truefrench|vff|vfq|dual[- ]?audio|english dub|french dub|hindi dub|latino|castellano|dublado)\b/i.test(lower);

  const norm = normalizeIsoLangCode(txt);
  const explicitBlockedMatch =
    norm !== 'und' && BLOCKED_DUB_LANGS.has(norm) && norm !== expectedOrigLang
      ? norm
      : (() => {
          const langWordMap: Array<[RegExp, string]> = [
            [/\b(?:french|français|francais|vf|truefrench|vff|vfq)\b/i, 'fr'],
            [/\b(?:spanish|español|espanol|latino|castellano)\b/i, 'es'],
            [/\b(?:hindi|hind)\b/i, 'hi'],
            [/\b(?:german|deutsch)\b/i, 'de'],
            [/\b(?:italian|italiano)\b/i, 'it'],
            [/\b(?:portuguese|português|dublado)\b/i, 'pt'],
            [/\b(?:russian|русский)\b/i, 'ru'],
            [/\b(?:turkish|türkçe|turkce)\b/i, 'tr'],
            [/\b(?:polish|polski)\b/i, 'pl'],
            [/\b(?:tamil)\b/i, 'ta'],
            [/\b(?:telugu)\b/i, 'te'],
            [/\b(?:indonesian)\b/i, 'id'],
          ];
          for (const [re, code] of langWordMap) {
            if (re.test(lower) && code !== expectedOrigLang) return code;
          }
          return '';
        })();

  if (explicitBlockedMatch && !/\b(?:multi|original|orig)\b/i.test(lower)) {
    return { action: 'block', dubLang: explicitBlockedMatch };
  }

  const saysEnglish = norm === 'en' || /\b(?:english|eng)\b/i.test(lower);
  if (expectedOrigLang && expectedOrigLang !== 'en' && (saysEnglish || (saysDub && !saysOriginal))) {
    return { action: 'dub', dubLang: saysEnglish ? 'en' : undefined };
  }

  if (saysDub && !saysOriginal && expectedOrigLang !== 'en') {
    return { action: 'dub' };
  }

  if (expectedOrigLang && norm !== 'und' && norm === expectedOrigLang) {
    return { action: 'orig' };
  }
  if (/\b(?:original|orig)\b/i.test(lower) || (expectedOrigLang === 'ja' && /\b(?:sub|subbed|japanese|jpn)\b/i.test(lower))) {
    return { action: 'orig' };
  }

  return { action: 'neutral' };
}

function isCamReleaseHint(rawText: string | undefined | null): boolean {
  const txt = String(rawText || '').trim();
  if (!txt) return false;
  return /\b(?:cam|hdcam|camrip|hd-?ts|telesync|hd-?tc|telecine|screener|dvdscr|workprint|r5)\b/i.test(
    txt
  );
}

function cleanStreamLabel(raw: string): string {
  const cleaned = raw.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
  if (/4k|2160/i.test(cleaned)) return '4K';
  if (/1080/i.test(cleaned)) return '1080p';
  if (/720|hd/i.test(cleaned)) return '720p';
  return 'HD';
}

async function verifyDirectM3u8Stream(
  candidate: ExtractedStreamCandidate,
  refererUrl: string,
  expectedOrigLang: string,
  mediaType: MediaType,
  expectedMovieMeta?: ExpectedMovieMeta | null
): Promise<{
  cleanUrl: string;
  qualityLabel: string;
  latencyMs: number;
  resolutionScore: number;
  langScore: number;
  dubLang?: string;
  isHevcOnly: boolean;
  durationMismatchWarning?: boolean;
} | null> {
  const cleanUrl = candidate.rawUrl.split('#')[0].trim();
  if (!cleanUrl.startsWith('http')) return null;

  let refOrigin = 'https://player.vidzee.wtf';
  try {
    refOrigin = new URL(refererUrl).origin;
  } catch {
    // ignore
  }
  const headers = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
    Referer: refererUrl,
    Origin: refOrigin,
    Accept: '*/*',
  };

  const t0 = Date.now();
  try {
    let res = await fetch(cleanUrl, {
      signal: AbortSignal.timeout(6500),
      headers,
    }).catch(() => null);
    if ((!res || res.status === 502 || res.status === 503) && cleanUrl.includes('workers.dev')) {
      await new Promise((r) => setTimeout(r, 200));
      res = await fetch(cleanUrl, {
        signal: AbortSignal.timeout(6500),
        headers,
      }).catch(() => null);
    }
    if (!res || !res.ok) return null;
    const text = (await res.text()).replace(/^\uFEFF/, '');
    if (!text.trimStart().startsWith('#EXTM3U')) return null;

    let qualityLabel = cleanStreamLabel(candidate.label);
    let resolutionScore =
      qualityLabel === '4K' ? 2160 : qualityLabel === '1080p' ? 1080 : 720;
    let subPlaylistText = text;
    let subPlaylistBase = res.url || cleanUrl;
    let isHevcOnly = false;

    const masterLines = text.split(/\r?\n/).map((l) => l.trim());
    const hlsAudioEntries = masterLines
      .filter((l) => l.startsWith('#EXT-X-MEDIA:') && /TYPE=AUDIO/i.test(l))
      .map((l) => {
        const langAttr = l.match(/LANGUAGE="([^"]+)"/i)?.[1] || '';
        const nameAttr = l.match(/NAME="([^"]+)"/i)?.[1] || '';
        const isDefault = /DEFAULT=YES/i.test(l);
        const normLang = normalizeIsoLangCode(langAttr || nameAttr);
        return { lang: normLang, isDefault };
      })
      .filter((e) => e.lang !== 'und');
    hlsAudioEntries.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
    const hlsMediaAudioLangs = hlsAudioEntries.map((e) => e.lang);

    if (text.includes('#EXT-X-STREAM-INF')) {
      const variants: Array<{ url: string; height: number; isHevc: boolean }> = [];
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (line.startsWith('#EXT-X-STREAM-INF')) {
          const resMatch = line.match(/RESOLUTION=\d+x(\d+)/i);
          const height = resMatch ? parseInt(resMatch[1], 10) : 720;
          const codecsMatch = line.match(/CODECS="([^"]+)"/i)?.[1] || '';
          const isHevc = /\b(hev1|hvc1|av01)\b/i.test(codecsMatch) && !/\bavc1\b/i.test(codecsMatch);
          const nextUri = lines
            .slice(i + 1)
            .find((l) => l.trim() && !l.trim().startsWith('#'));
          if (nextUri) {
            try {
              const absVar = new URL(nextUri.trim(), subPlaylistBase).toString();
              variants.push({ url: absVar, height, isHevc });
            } catch {
              // ignore invalid variant URL
            }
          }
        }
      }
      if (variants.length > 0) {
        variants.sort((a, b) => {
          if (a.isHevc !== b.isHevc) return a.isHevc ? 1 : -1;
          return b.height - a.height;
        });
        isHevcOnly = variants.every((v) => v.isHevc);

        let loadedVar = false;
        for (const candVar of variants.slice(0, 3)) {
          try {
            const varRes = await fetch(candVar.url, {
              signal: AbortSignal.timeout(6500),
              headers,
            });
            if (!varRes.ok) continue;
            const varText = (await varRes.text()).replace(/^\uFEFF/, '');
            if (!varText.trimStart().startsWith('#EXTM3U')) continue;
            subPlaylistText = varText;
            subPlaylistBase = varRes.url || candVar.url;
            resolutionScore = candVar.height;
            qualityLabel =
              candVar.height >= 2160
                ? '4K'
                : candVar.height >= 1080
                ? '1080p'
                : candVar.height >= 720
                ? '720p'
                : `${candVar.height}p`;
            loadedVar = true;
            break;
          } catch {
            // try next variant
          }
        }
        if (!loadedVar) return null;
      }
    }

    const totalPlaylistDuration = sumM3u8DurationSeconds(subPlaylistText);
    if (isDurationMismatchedForEpisode(mediaType, totalPlaylistDuration)) {
      return null;
    }
    const isCompleteVod = /#EXT-X-ENDLIST/i.test(subPlaylistText);
    const movieDurEval =
      mediaType === 'movie'
        ? evaluateMovieDuration(totalPlaylistDuration, expectedMovieMeta?.runtimeSeconds || 0, isCompleteVod)
        : { allowed: true, mismatchWarning: false };
    if (!movieDurEval.allowed) {
      return null;
    }

    registerAllowedStreamUrl(cleanUrl);
    registerAllowedStreamUrl(subPlaylistBase);

    // Must verify actual segment 0 binary bytes (rejects "Invalid encrypted URL" text errors & 70-byte 1x1 PNG placeholders!)
    const segUri = subPlaylistText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('#'));
    if (!segUri) return null;

    let probedAudioLangs = hlsMediaAudioLangs;
    const probeChunks: Buffer[] = [];
    const absSegUrl = new URL(segUri, subPlaylistBase).toString();
    registerAllowedStreamUrl(absSegUrl);
    const mapUriMatch = subPlaylistText.match(/#EXT-X-MAP:URI=(["'])([^"']+)\1/i);
    if (mapUriMatch) {
      const absMapUrl = new URL(mapUriMatch[2], subPlaylistBase).toString();
      registerAllowedStreamUrl(absMapUrl);
      if (absMapUrl.split('#')[0] !== absSegUrl.split('#')[0]) {
        try {
          const mapRes = await fetch(absMapUrl, {
            signal: AbortSignal.timeout(3200),
            headers: { ...headers, Range: 'bytes=0-131071' },
          });
          if (mapRes.ok || mapRes.status === 206) {
            probeChunks.push(Buffer.from(await mapRes.arrayBuffer()));
          }
        } catch {
          // ignore init map probe failure
        }
      }
    }

    let segRes = await fetch(absSegUrl, {
      signal: AbortSignal.timeout(6000),
      headers: { ...headers, Range: 'bytes=0-262143' },
    }).catch(() => null);
    if (!segRes || segRes.status === 403 || segRes.status === 405 || segRes.status === 416) {
      segRes = await fetch(absSegUrl, {
        signal: AbortSignal.timeout(6000),
        headers,
      }).catch(() => null);
    }
    if (!segRes || (!segRes.ok && segRes.status !== 206)) return null;

    let segRawBuf: Buffer;
    if (segRes.body) {
      const reader = segRes.body.getReader();
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      while (totalBytes < 262144) {
        const { value, done } = await reader.read();
        if (done || !value) break;
        chunks.push(value);
        totalBytes += value.length;
      }
      reader.cancel().catch(() => undefined);
      segRawBuf = Buffer.concat(chunks);
    } else {
      segRawBuf = Buffer.from(await segRes.arrayBuffer());
    }
    const cleanedSeg = stripSpoofedImageHeaderForProbe(segRawBuf);
    const keyMatch = subPlaylistText.match(/#EXT-X-KEY:[^\r\n]*METHOD=AES-128[^\r\n]*URI=(["'])([^"']+)\1/i);
    if (keyMatch) {
      try {
        const absKeyUrl = new URL(keyMatch[2], subPlaylistBase).toString();
        registerAllowedStreamUrl(absKeyUrl);
      } catch {
        // ignore invalid key URL
      }
      const headSample = segRawBuf.subarray(0, 64).toString('utf8');
      if (segRawBuf.length < 1024 || /^(?:\s*<|\s*\{|invalid|error|not found)/i.test(headSample)) {
        return null;
      }
    } else if (!hasValidVideoSegmentMagic(cleanedSeg)) {
      return null;
    }
    probeChunks.push(cleanedSeg);

    const info = probeBufferAudioAndVideo(Buffer.concat(probeChunks));
    const probedHasExplicitLang = info.audioLangs.some((l) => l !== 'und');
    const manifestHasExplicitLang = probedAudioLangs.some((l) => l !== 'und');
    if (info.audioLangs.length > 0 && (probedHasExplicitLang || !manifestHasExplicitLang)) {
      probedAudioLangs = info.audioLangs;
    }
    if (info.videoCodec === 'hevc' || info.videoCodec === 'h265' || info.videoCodec === 'av1') {
      isHevcOnly = true;
    }
    if (info.videoHeight > 0 && (resolutionScore <= 720 || info.videoHeight > resolutionScore)) {
      resolutionScore = info.videoHeight;
      qualityLabel =
        info.videoHeight >= 2160
          ? '4K'
          : info.videoHeight >= 1080
          ? '1080p'
          : info.videoHeight >= 720
          ? '720p'
          : `${info.videoHeight}p`;
    }

    const langEval = evaluateStreamLanguage(probedAudioLangs, expectedOrigLang);
    if (!langEval.allowed) {
      return null;
    }

    const latencyMs = Math.max(1, Date.now() - t0);
    return {
      cleanUrl,
      qualityLabel,
      latencyMs,
      resolutionScore,
      langScore: langEval.langScore,
      dubLang: langEval.dubLang,
      isHevcOnly,
      durationMismatchWarning: movieDurEval.mismatchWarning,
    };
  } catch {
    return null;
  }
}

async function verifyDirectMp4Stream(params: {
  rawUrl: string;
  label: string;
  refererUrl: string;
  omitUa?: boolean;
  expectedOrigLang: string;
  mediaType: MediaType;
  codecHint?: string;
  expectedMovieMeta?: ExpectedMovieMeta | null;
}): Promise<{
  cleanUrl: string;
  qualityLabel: string;
  latencyMs: number;
  resolutionScore: number;
  langScore: number;
  dubLang?: string;
  isHevcOnly: boolean;
  durationMismatchWarning?: boolean;
  omitUa: boolean;
  referer: string;
} | null> {
  const cleanUrl = params.rawUrl.split('#')[0].trim();
  if (!cleanUrl.startsWith('http')) return null;

  const ua =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36';
  let omitUa = Boolean(params.omitUa || /\.hakunaymatata\.com/i.test(cleanUrl));
  let effectiveReferer = params.refererUrl || 'none';
  if (omitUa) effectiveReferer = 'none';

  const t0 = Date.now();
  try {
    const attemptFetch = async (useNoUa: boolean, refVal: string) => {
      const hdrs: Record<string, string> = { Accept: '*/*', Range: 'bytes=0-262143' };
      if (!useNoUa) hdrs['User-Agent'] = ua;
      if (refVal && refVal !== 'none') hdrs.Referer = refVal;
      return fetch(cleanUrl, { signal: AbortSignal.timeout(6500), headers: hdrs }).catch(() => null);
    };

    let res = await attemptFetch(omitUa, effectiveReferer);
    if (res && (res.status === 428 || res.status === 429 || res.status === 403) && (!omitUa || effectiveReferer !== 'none')) {
      omitUa = true;
      effectiveReferer = 'none';
      res = await attemptFetch(true, 'none');
    }
    if (!res || (!res.ok && res.status !== 206) || !res.body) return null;

    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('text/html') || ct.startsWith('image/')) return null;

    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    while (totalBytes < 262144) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      chunks.push(value);
      totalBytes += value.length;
    }
    reader.cancel().catch(() => undefined);
    const buf = Buffer.concat(chunks);
    if (buf.length < 4096) return null;

    const box = buf.subarray(4, 8).toString('ascii');
    if (box !== 'ftyp' && box !== 'moov' && box !== 'mdat' && !ct.startsWith('video/')) {
      return null;
    }

    const probe = probeBufferAudioAndVideo(buf);
    if (probe.durationSeconds > 0 && isDurationMismatchedForEpisode(params.mediaType, probe.durationSeconds)) {
      return null;
    }
    const movieDurEval =
      params.mediaType === 'movie'
        ? evaluateMovieDuration(probe.durationSeconds, params.expectedMovieMeta?.runtimeSeconds || 0, true)
        : { allowed: true, mismatchWarning: false };
    if (!movieDurEval.allowed) return null;

    const langEval = evaluateStreamLanguage(probe.audioLangs, params.expectedOrigLang);
    if (!langEval.allowed) return null;

    registerAllowedStreamUrl(cleanUrl);

    const parsedLabelRes = parseInt(params.label.replace(/\D/g, ''), 10) || 0;
    const height = probe.videoHeight || (parsedLabelRes >= 240 ? parsedLabelRes : 720);
    const qualityLabel =
      height >= 2160
        ? '4K'
        : height >= 1080
        ? '1080p'
        : height >= 720
        ? '720p'
        : height >= 480
        ? '480p'
        : `${height}p`;
    const codecHintLower = String(params.codecHint || '').toLowerCase();
    const isHevcOnly =
      /hevc|h265|hev1|hvc1|av01/.test(codecHintLower) ||
      /hevc|h265|av1/.test(probe.videoCodec) ||
      /\/h265\//i.test(cleanUrl);

    return {
      cleanUrl,
      qualityLabel,
      latencyMs: Math.max(1, Date.now() - t0),
      resolutionScore: height,
      langScore: langEval.langScore,
      dubLang: langEval.dubLang,
      isHevcOnly,
      durationMismatchWarning: movieDurEval.mismatchWarning,
      omitUa,
      referer: effectiveReferer,
    };
  } catch {
    return null;
  }
}

async function fetchTextWithRetry(
  url: string,
  headers: Record<string, string>,
  timeoutMs = 7000
): Promise<string | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(timeoutMs),
        headers,
      });
      if (res.ok) {
        return await res.text();
      }
    } catch {
      // retry once after short jitter
    }
    if (attempt === 0) {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  return null;
}

/**
 * Pure TypeScript Dean Edwards p,a,c,k,e,d unpacker (zero eval / new Function).
 */
function unpackDeanEdwardsPacker(sourceHtml: string): string {
  const m = sourceHtml.match(
    /eval\(function\(p,a,c,k,e,[dr]\)\{[\s\S]*?\}\('([\s\S]*?)',(\d+),(\d+),'([^']+)'\.split\('\|'\)/
  );
  if (!m) return '';
  const payload = m[1];
  const radix = parseInt(m[2], 10);
  const symCount = parseInt(m[3], 10);
  const dict = m[4].split('|');
  if (!Number.isFinite(radix) || radix < 2 || dict.length === 0) return '';

  const encodeBase = (c: number): string => {
    const first = c < radix ? '' : encodeBase(Math.floor(c / radix));
    const rem = c % radix;
    const ch = rem > 35 ? String.fromCharCode(rem + 29) : rem.toString(36);
    return first + ch;
  };

  const lookup = new Map<string, string>();
  for (let i = 0; i < Math.min(symCount, dict.length); i++) {
    if (dict[i]) lookup.set(encodeBase(i), dict[i]);
  }
  return payload.replace(/\b\w+\b/g, (word) => lookup.get(word) ?? word);
}

async function fetchJsonWithRetry(
  url: string,
  headers: Record<string, string>,
  timeoutMs = 3800
): Promise<any | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(timeoutMs),
        headers,
      });
      if (res.ok) {
        return await res.json().catch(() => null);
      }
      if (res.status !== 502 && res.status !== 503 && res.status !== 504 && res.status !== 429) {
        return null;
      }
    } catch {
      // retry once on transient timeout/reset
    }
    if (attempt === 0) {
      await new Promise((r) => setTimeout(r, 180));
    }
  }
  return null;
}

async function fetchVidZeeDirectHlsStreams(params: {
  id: string;
  mediaType: MediaType;
  seasonNumber: number;
  episodeNumber: number;
  subtitleLabel: string;
  expectedOrigLang: string;
  expectedMovieMeta?: ExpectedMovieMeta | null;
}): Promise<
  Array<
    WebSourceLink & {
      resolutionScore?: number;
      langScore?: number;
      dubLang?: string;
      isHevcOnly?: boolean;
      isCamRelease?: boolean;
      durationMismatchWarning?: boolean;
    }
  >
> {
  const { id, mediaType, seasonNumber, episodeNumber, subtitleLabel, expectedOrigLang, expectedMovieMeta } = params;
  if (!id) return [];

  const basePath =
    mediaType === 'movie'
      ? `https://core.vidzee.wtf/streams/movie/${encodeURIComponent(id)}`
      : `https://core.vidzee.wtf/streams/tv/${encodeURIComponent(id)}/${seasonNumber}/${episodeNumber}`;

  const vzHeaders = {
    Referer: 'https://player.vidzee.wtf/',
    Origin: 'https://player.vidzee.wtf',
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
  };

  const serverKeys = ['dcloud', 'tik', 'v6:English', 'peak'];
  const decryptedCandidates = await Promise.all(
    serverKeys.map(async (srv) => {
      try {
        const json = await fetchJsonWithRetry(
          `${basePath}?s=${encodeURIComponent(srv)}&e=1`,
          vzHeaders,
          6000
        );
        if (!json || typeof json.c !== 'string' || json.c.length < 24) return null;
        const dec = await decryptVidZeeCiphertext(json.c, 'player.vidzee.wtf');
        if (!dec || !dec.url) return null;
        return { srv, dec };
      } catch {
        return null;
      }
    })
  );

  const seenUrls = new Set<string>();
  const validCandidates = decryptedCandidates.filter((item): item is NonNullable<typeof item> => {
    if (!item) return false;
    const key = item.dec.url.split('#')[0];
    if (seenUrls.has(key)) return false;
    seenUrls.add(key);
    return true;
  });
  if (validCandidates.length === 0) return [];

  const verifiedList = await Promise.all(
    validCandidates.map(async ({ srv, dec }) => {
      const ref = dec.headers?.Referer || dec.headers?.referer || 'https://player.vidzee.wtf/';
      const hint = detectCandidateLanguageHint(
        [srv, dec.language].filter(Boolean).join(' '),
        expectedOrigLang
      );
      const v = await verifyDirectM3u8Stream(
        { label: '720p', rawUrl: dec.url },
        ref,
        expectedOrigLang,
        mediaType,
        expectedMovieMeta
      );
      if (!v) return null;
      const isEnglishKeyDub = srv === 'v6:English' && Boolean(expectedOrigLang) && expectedOrigLang !== 'en';
      const isOtherDub = hint.action === 'block';
      const isEnDub = hint.action === 'dub' || isEnglishKeyDub;
      const adjustedLangScore = isOtherDub
        ? Math.min(v.langScore, -50)
        : isEnDub
        ? Math.min(v.langScore, -10)
        : hint.action === 'orig' && v.langScore >= 0
        ? Math.max(v.langScore, 24)
        : v.langScore;
      const dubLang = isOtherDub
        ? hint.dubLang || v.dubLang
        : isEnDub
        ? 'en'
        : v.dubLang;
      const isCamRelease = isCamReleaseHint([srv, dec.language, dec.url].filter(Boolean).join(' '));
      return {
        ...v,
        langScore: adjustedLangScore,
        dubLang,
        isCamRelease,
        referer: ref,
      };
    })
  );

  const live = verifiedList
    .filter((x): x is NonNullable<typeof x> => Boolean(x))
    .sort((a, b) => (b.resolutionScore || 0) - (a.resolutionScore || 0));
  return live.map((item, idx) => ({
    title: idx === 0 ? `المصدر الأفضل · ${item.qualityLabel}` : `مصدر بديل · ${item.qualityLabel}`,
    url: buildStreamProxyUrl('hls', item.cleanUrl, item.referer),
    sourceType: 'video',
    subtitleLabel,
    providerName: 'NYXO Direct HLS',
    isBackup: idx > 0,
    supportsSubtitles: true,
    latencyMs: item.latencyMs,
    resolutionScore: item.resolutionScore,
    langScore: item.langScore,
    dubLang: item.dubLang,
    isHevcOnly: item.isHevcOnly,
    isCamRelease: item.isCamRelease,
    durationMismatchWarning: item.durationMismatchWarning,
  }));
}

async function fetch2EmbedDirectHlsStreams(params: {
  id: string;
  mediaType: MediaType;
  seasonNumber: number;
  episodeNumber: number;
  subtitleLabel: string;
  expectedOrigLang: string;
  expectedMovieMeta?: ExpectedMovieMeta | null;
}): Promise<
  Array<
    WebSourceLink & {
      resolutionScore?: number;
      langScore?: number;
      dubLang?: string;
      isHevcOnly?: boolean;
      durationMismatchWarning?: boolean;
    }
  >
> {
  const { id, mediaType, seasonNumber, episodeNumber, subtitleLabel, expectedOrigLang, expectedMovieMeta } = params;
  if (!id) return [];

  const UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36';
  const embedUrl =
    mediaType === 'movie'
      ? `https://www.2embed.cc/embed/${encodeURIComponent(id)}`
      : `https://www.2embed.cc/embedtv/${encodeURIComponent(id)}&s=${seasonNumber}&e=${episodeNumber}`;

  try {
    const html = await fetchTextWithRetry(
      embedUrl,
      { 'User-Agent': UA, Referer: 'https://www.2embed.cc/' },
      6000
    );
    if (!html) return [];

    const swishMatch = html.match(/https?:\/\/streamsrcs\.2embed\.cc\/swish\?id=([a-z0-9]+)/i);
    if (!swishMatch) return [];

    const swishHtml = await fetchTextWithRetry(
      swishMatch[0],
      { 'User-Agent': UA, Referer: embedUrl },
      5500
    );
    const frameSrcId =
      swishHtml?.match(/<iframe[^>]+src=["']([^"']+)["'][^>]+id=["']framesrc["']/i)?.[1] ||
      swishHtml?.match(/id=["']framesrc["'][^>]+src=["']([^"']+)["']/i)?.[1] ||
      swishMatch[1];
    if (!frameSrcId) return [];

    const vcdnUrl = frameSrcId.startsWith('http')
      ? frameSrcId
      : `https://2vcdn.skin/e/${frameSrcId.replace(/^\/+/, '')}`;
    const vcdnHtml = await fetchTextWithRetry(
      vcdnUrl,
      { 'User-Agent': UA, Referer: swishMatch[0] },
      6000
    );
    if (!vcdnHtml) return [];

    const unpacked = unpackDeanEdwardsPacker(vcdnHtml);
    const jsonMatch = unpacked.match(/var\s+links\s*=\s*(\{[^}]+\})/);
    if (!jsonMatch) return [];

    const linksObj = JSON.parse(jsonMatch[1]) as Record<string, string>;
    const rawStreamPaths = Array.from(
      new Set(
        [linksObj.hls4, linksObj.hls2, linksObj.hls3]
          .filter((u): u is string => typeof u === 'string' && u.trim().length > 4)
          .map((u) => new URL(u.trim(), 'https://2vcdn.skin/').toString())
      )
    );

    const verifiedAll = await Promise.all(
      rawStreamPaths.map(async (absUrl) => {
        const verified = await verifyDirectM3u8Stream(
          { label: '720p', rawUrl: absUrl },
          'https://2vcdn.skin/',
          expectedOrigLang,
          mediaType,
          expectedMovieMeta
        );
        if (!verified) return null;
        return {
          title: `مصدر مباشر · ${verified.qualityLabel}`,
          url: buildStreamProxyUrl('hls', verified.cleanUrl, 'https://2vcdn.skin/'),
          sourceType: 'video' as const,
          subtitleLabel,
          providerName: 'NYXO Direct HLS',
          isBackup: true,
          supportsSubtitles: true,
          latencyMs: verified.latencyMs,
          resolutionScore: verified.resolutionScore,
          langScore: verified.langScore,
          dubLang: verified.dubLang,
          isHevcOnly: verified.isHevcOnly,
          durationMismatchWarning: verified.durationMismatchWarning,
        };
      })
    );
    return verifiedAll.filter((x): x is NonNullable<typeof x> => Boolean(x));
  } catch {
    return [];
  }
}

const DEFAULT_VIDNEST_CONFIG = {
  apiOrigin: 'https://promox.vidnest.fun',
  secret: 'K3p8vQ2mX9rL5wZ0fN7bG1sH4tJ6dC9_y8S3wM1nQ5pL2',
  workers: [
    'https://vidproxy.earn-1.workers.dev',
    'https://vidproxy.earn-2.workers.dev',
    'https://vidproxy.earn-3.workers.dev',
  ],
};

let cachedVidNestRuntimeConfig: {
  apiOrigin: string;
  secret: string;
  workers: string[];
  expiresAt: number;
  lastRefreshAttempt: number;
} = {
  ...DEFAULT_VIDNEST_CONFIG,
  expiresAt: 0,
  lastRefreshAttempt: 0,
};

async function getVidNestRuntimeConfig(forceRefresh = false): Promise<{
  apiOrigin: string;
  secret: string;
  workers: string[];
}> {
  const now = Date.now();
  if (!forceRefresh && cachedVidNestRuntimeConfig.expiresAt > now) {
    return cachedVidNestRuntimeConfig;
  }
  if (forceRefresh && now - cachedVidNestRuntimeConfig.lastRefreshAttempt < 5 * 60_000) {
    return cachedVidNestRuntimeConfig;
  }
  cachedVidNestRuntimeConfig.lastRefreshAttempt = now;

  try {
    const UA =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36';
    const html = await fetchTextWithRetry('https://vidnest.fun/movie/27205', { 'User-Agent': UA }, 4000);
    if (html) {
      const hashChunks = Array.from(
        new Set(Array.from(html.matchAll(/\/_next\/static\/chunks\/[a-f0-9]{12,24}\.js/g)).map((m) => m[0]))
      );
      const chunks =
        hashChunks.length > 0
          ? hashChunks
          : Array.from(
              new Set(Array.from(html.matchAll(/\/_next\/static\/chunks\/[^"'\s]+\.js/g)).map((m) => m[0]))
            );
      let apiOrigin = cachedVidNestRuntimeConfig.apiOrigin;
      let secret = cachedVidNestRuntimeConfig.secret;
      let workers = cachedVidNestRuntimeConfig.workers;

      // Scan hashed app chunks fast (~400ms)
      await Promise.all(
        chunks.slice(0, 12).map(async (cp) => {
          const js = await fetchTextWithRetry(`https://vidnest.fun${cp}`, { 'User-Agent': UA }, 2600);
          if (!js) return;
          const apiMatch = js.match(/https:\/\/[a-z0-9.-]+\.vidnest\.fun/i)?.[0];
          if (apiMatch && !/\/\/(?:www\.)?vidnest\.fun$/i.test(apiMatch)) {
            apiOrigin = apiMatch;
          }
          const workerMatches = Array.from(
            new Set(js.match(/https:\/\/vidproxy\.[a-z0-9.-]+\.workers\.dev/gi) || [])
          );
          if (workerMatches.length > 0) {
            workers = workerMatches;
            for (const workerOrigin of workerMatches) {
              registerAllowedStreamUrl(workerOrigin);
            }
          }
          if (apiMatch) {
            for (const sm of js.matchAll(/["']([A-Za-z0-9_]{40,52})["']/g)) {
              const cand = sm[1];
              if (/[A-Z]/.test(cand) && /[a-z]/.test(cand) && /[0-9]/.test(cand)) {
                secret = cand;
                break;
              }
            }
          }
        })
      );

      cachedVidNestRuntimeConfig = {
        apiOrigin,
        secret,
        workers,
        expiresAt: now + 30 * 60_000,
        lastRefreshAttempt: now,
      };
      return cachedVidNestRuntimeConfig;
    }
  } catch {
    // keep known config
  }

  cachedVidNestRuntimeConfig = {
    ...cachedVidNestRuntimeConfig,
    expiresAt: now + 10 * 60_000,
  };
  return cachedVidNestRuntimeConfig;
}

function decryptVidNestPayload(json: any, secret = DEFAULT_VIDNEST_CONFIG.secret): any | null {
  const trySecrets = secret === DEFAULT_VIDNEST_CONFIG.secret
    ? [secret]
    : [secret, DEFAULT_VIDNEST_CONFIG.secret];
  for (const s of trySecrets) {
    try {
      if (!json || json.v !== 2 || typeof json.d !== 'string' || typeof json.n !== 'string') {
        return null;
      }
      const key = createHash('sha256').update(`${json.n}|${s}`).digest();
      const raw = Buffer.from(json.d, 'base64url');
      if (raw.length < 28) return null;
      const iv = raw.subarray(0, 12);
      const tag = raw.subarray(raw.length - 16);
      const ct = raw.subarray(12, raw.length - 16);
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      const dec = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
      return JSON.parse(dec);
    } catch {
      // try next secret
    }
  }
  return null;
}

const vidnestSubtitlesCache = new Map<string, { tracks: any[]; expiresAt: number }>();

function extractVidNestSubtitleTracks(dec: any): any[] {
  const tracks: any[] = [];
  if (Array.isArray(dec?.subtitles)) {
    for (const s of dec.subtitles) {
      const u = typeof s?.url === 'string' ? s.url.trim() : '';
      const lang = String(s?.lang || s?.label || '').trim();
      if (u.startsWith('http') && lang) {
        tracks.push({
          id: `vn_fx_${tracks.length}`,
          url: u,
          fileName: `Stream Sync (${lang})`,
          sourceName: 'Stream Sync',
          lang,
        });
      }
    }
  }
  const captions = dec?.data?.stream?.captions;
  if (Array.isArray(captions)) {
    for (const c of captions) {
      const u = typeof c?.url === 'string' ? c.url.trim() : '';
      const lang = String(c?.language || c?.lanName || c?.lan || '').trim();
      if (u.startsWith('http') && lang) {
        tracks.push({
          id: `vn_vl_${c.id || tracks.length}`,
          url: u,
          fileName: `Stream Official (${lang})`,
          sourceName: 'Official Captions',
          lang,
        });
      }
    }
  }
  return tracks;
}

function storeVidNestSubtitles(
  key: string,
  dec: any
): void {
  const incoming = extractVidNestSubtitleTracks(dec);
  if (incoming.length === 0) return;
  const existing = vidnestSubtitlesCache.get(key);
  const merged = [...(existing && existing.expiresAt > Date.now() ? existing.tracks : []), ...incoming];
  const seen = new Set<string>();
  const unique = merged.filter((t) => {
    if (seen.has(t.url)) return false;
    seen.add(t.url);
    return true;
  });
  setBoundedMap(vidnestSubtitlesCache, key, { tracks: unique, expiresAt: Date.now() + 15 * 60_000 }, 250);
}

async function getVidNestSubtitlesFallback(params: {
  tmdbId: string;
  mediaType: MediaType;
  seasonNumber: number;
  episodeNumber: number;
  preferredLang: string;
}): Promise<any[]> {
  const { tmdbId, mediaType, seasonNumber, episodeNumber, preferredLang } = params;
  if (!tmdbId || !/^\d+$/.test(tmdbId)) return [];
  const subKey = `${tmdbId}:${mediaType === 'movie' ? 'movie' : 'tv'}:${seasonNumber}:${episodeNumber}`;
  let cached = vidnestSubtitlesCache.get(subKey);
  if (!cached || cached.expiresAt <= Date.now()) {
    const cfg = await getVidNestRuntimeConfig();
    const ua =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36';
    const hdrs = { Referer: 'https://vidnest.fun/', Origin: 'https://vidnest.fun', 'User-Agent': ua };
    const suffix =
      mediaType === 'movie'
        ? `movie/${encodeURIComponent(tmdbId)}`
        : `tv/${encodeURIComponent(tmdbId)}/${seasonNumber}/${episodeNumber}`;
    await Promise.all(
      ['vidlink', 'flixhq'].map(async (prov) => {
        try {
          const nonce = randomBytes(16).toString('base64url');
          const json = await fetchJsonWithRetry(
            `${cfg.apiOrigin}/${prov}/${suffix}?_n=${encodeURIComponent(nonce)}`,
            hdrs,
            3500
          );
          const dec = decryptVidNestPayload(json, cfg.secret);
          if (dec) storeVidNestSubtitles(subKey, dec);
        } catch {
          // ignore
        }
      })
    );
    cached = vidnestSubtitlesCache.get(subKey);
  }
  if (!cached) return [];
  return cached.tracks
    .filter((t) => matchesPreferredSubtitleLang(String(t.lang || ''), preferredLang))
    .slice(0, 4)
    .map((t, idx) => ({ ...t, id: `${t.id}_${idx}`, lang: preferredLang }));
}

async function fetchVidNestDirectHlsStreams(params: {
  tmdbId: string;
  anilistId?: number;
  anilistEpisode?: number;
  mediaType: MediaType;
  seasonNumber: number;
  episodeNumber: number;
  subtitleLabel: string;
  expectedOrigLang: string;
  expectedMovieMeta?: ExpectedMovieMeta | null;
  forceConfigRefresh?: boolean;
}): Promise<
  Array<
    WebSourceLink & {
      resolutionScore?: number;
      langScore?: number;
      dubLang?: string;
      isHevcOnly?: boolean;
      isCamRelease?: boolean;
      durationMismatchWarning?: boolean;
    }
  >
> {
  const {
    tmdbId,
    anilistId,
    anilistEpisode,
    mediaType,
    seasonNumber,
    episodeNumber,
    subtitleLabel,
    expectedOrigLang,
    expectedMovieMeta,
    forceConfigRefresh = false,
  } = params;

  const cfg = await getVidNestRuntimeConfig(forceConfigRefresh);

  const ua =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36';
  const vidnestHeaders = {
    Referer: 'https://vidnest.fun/',
    Origin: 'https://vidnest.fun',
    'User-Agent': ua,
  };

  interface EndpointSpec {
    url: string;
    defaultRef: string;
    providerTag: string;
    isDubFallback?: boolean;
  }

  const specs: EndpointSpec[] = [];

  if ((mediaType === 'anime' || (mediaType === 'movie' && expectedOrigLang === 'ja')) && anilistId) {
    const ep = anilistEpisode || (mediaType === 'movie' ? 1 : episodeNumber || 1);
    specs.push(
      {
        url: `${cfg.apiOrigin}/hianime/anime/${anilistId}/${ep}/sub/hd-1`,
        defaultRef: 'https://megaplay.buzz/',
        providerTag: 'NYXO Anime HD-1',
      },
      {
        url: `${cfg.apiOrigin}/hianime/anime/${anilistId}/${ep}/sub/hd-2`,
        defaultRef: 'https://megaplay.buzz/',
        providerTag: 'NYXO Anime HD-2',
      },
      {
        url: `${cfg.apiOrigin}/hianime/anime/${anilistId}/${ep}/dub/hd-1`,
        defaultRef: 'https://megaplay.buzz/',
        providerTag: 'NYXO Anime Dub',
        isDubFallback: true,
      }
    );
  }

  if (tmdbId && /^\d+$/.test(tmdbId)) {
    const tmdbSuffix =
      mediaType === 'movie'
        ? `movie/${encodeURIComponent(tmdbId)}`
        : `tv/${encodeURIComponent(tmdbId)}/${seasonNumber}/${episodeNumber}`;

    specs.push(
      {
        url: `${cfg.apiOrigin}/vidlink/${tmdbSuffix}`,
        defaultRef: 'https://vidnest.fun/',
        providerTag: 'NYXO Direct',
      },
      {
        url: `${cfg.apiOrigin}/flixhq/${tmdbSuffix}`,
        defaultRef: 'https://vidnest.fun/',
        providerTag: 'NYXO Direct HLS',
      },
      {
        url: `${cfg.apiOrigin}/hollymoviehd/${tmdbSuffix}`,
        defaultRef: 'https://vidnest.fun/',
        providerTag: 'NYXO Direct HLS',
      },
      {
        url: `${cfg.apiOrigin}/nextgencloudfabric/${tmdbSuffix}`,
        defaultRef: 'https://vidnest.fun/',
        providerTag: 'NYXO Direct HLS',
      },
      {
        url: `${cfg.apiOrigin}/rogflix/${tmdbSuffix}`,
        defaultRef: 'https://vidnest.fun/',
        providerTag: 'NYXO Direct HLS',
      },
      {
        url: `${cfg.apiOrigin}/yflix/${tmdbSuffix}`,
        defaultRef: 'https://vidnest.fun/',
        providerTag: 'NYXO Direct HLS',
      },
      {
        url: `${cfg.apiOrigin}/ophim/${tmdbSuffix}`,
        defaultRef: 'https://vidnest.fun/',
        providerTag: 'NYXO Direct HLS',
      },
      {
        url: `${cfg.apiOrigin}/vidzee/${tmdbSuffix}`,
        defaultRef: 'https://vidnest.fun/',
        providerTag: 'NYXO Direct HLS',
      },
      {
        url: `${cfg.apiOrigin}/primesrc/${tmdbSuffix}?embed=voe`,
        defaultRef: 'https://vidnest.fun/',
        providerTag: 'NYXO Direct HLS',
      },
      {
        url: `${cfg.apiOrigin}/allmovies/${tmdbSuffix}`,
        defaultRef: 'https://vidnest.fun/',
        providerTag: 'NYXO Direct HLS',
      }
    );
  }

  if (specs.length === 0) return [];

  const extractedUrls: Array<{
    rawUrl: string;
    referer: string;
    customHeaders?: Record<string, string>;
    label: string;
    providerTag: string;
    isDubFallback?: boolean;
    isOtherDubFallback?: boolean;
    dubLang?: string;
    isOrigHint?: boolean;
    isCamRelease?: boolean;
    streamKind?: 'hls' | 'mp4';
    codecHint?: string;
    omitUa?: boolean;
  }> = [];

  let anyRawResponseOk = false;
  const subCacheKey =
    tmdbId && /^\d+$/.test(tmdbId)
      ? `${tmdbId}:${mediaType === 'movie' ? 'movie' : 'tv'}:${seasonNumber}:${episodeNumber}`
      : '';

  await Promise.all(
    specs.map(async (spec) => {
      try {
        const nonce = randomBytes(16).toString('base64url');
        const reqUrl = `${spec.url}${spec.url.includes('?') ? '&' : '?'}_n=${encodeURIComponent(nonce)}`;
        const json = await fetchJsonWithRetry(reqUrl, vidnestHeaders, 6500);
        if (json && json.v === 2) anyRawResponseOk = true;
        const dec = decryptVidNestPayload(json, cfg.secret);
        if (!dec) return;

        if (subCacheKey) {
          storeVidNestSubtitles(subCacheKey, dec);
        }

        // Guard against providers returning a completely different movie (e.g. wrong slug/title/year)
        if (mediaType === 'movie' && expectedMovieMeta) {
          const payloadTitle =
            dec?.originalTitle ||
            dec?.original_title ||
            dec?.title ||
            dec?.name ||
            dec?.metadata?.title ||
            dec?.metadata?.name ||
            dec?.data?.title ||
            dec?.data?.subject?.title ||
            '';
          const payloadYear =
            dec?.year ||
            dec?.releaseYear ||
            dec?.release_year ||
            dec?.metadata?.year ||
            dec?.data?.subject?.releaseDate ||
            '';
          if (isMoviePayloadMismatched(payloadTitle, payloadYear, expectedMovieMeta)) {
            return;
          }
        }

        const topCustomHeaders =
          dec?.headers && typeof dec.headers === 'object' ? (dec.headers as Record<string, string>) : undefined;
        const ref =
          topCustomHeaders?.Referer ||
          topCustomHeaders?.referer ||
          spec.defaultRef;
        const decSubOrDub = String(dec?.metadata?.subOrDub || '').trim().toLowerCase();
        const topLangHint = detectCandidateLanguageHint(
          [dec?.language, dec?.lang, decSubOrDub].filter(Boolean).join(' '),
          expectedOrigLang
        );

        if (typeof dec.url === 'string' && dec.url.startsWith('http')) {
          const isMp4Url = /\.mp4(\?|$)/i.test(dec.url) || dec?.type === 'mp4';
          const isOtherDub = topLangHint.action === 'block';
          const isEnDub = Boolean(spec.isDubFallback || topLangHint.action === 'dub');
          extractedUrls.push({
            rawUrl: dec.url,
            referer: ref,
            customHeaders: topCustomHeaders,
            label: String(dec.quality || '720p'),
            providerTag: spec.providerTag,
            isDubFallback: isEnDub,
            isOtherDubFallback: isOtherDub,
            dubLang: isOtherDub ? topLangHint.dubLang : isEnDub ? 'en' : undefined,
            isOrigHint: Boolean(!spec.isDubFallback && topLangHint.action === 'orig'),
            isCamRelease: isCamReleaseHint([dec.quality, dec.title, dec.url].filter(Boolean).join(' ')),
            streamKind: isMp4Url ? 'mp4' : 'hls',
          });
        }

        const arrayCandidates = [
          ...(Array.isArray(dec.sources) ? dec.sources : []),
          ...(Array.isArray(dec.streams) ? dec.streams : []),
        ];
        for (const src of arrayCandidates) {
          const u = src?.url || src?.file;
          if (typeof u !== 'string' || !u.startsWith('http')) continue;
          if (mediaType === 'movie' && expectedMovieMeta) {
            if (isMoviePayloadMismatched(src?.title || src?.name, src?.year || src?.releaseYear, expectedMovieMeta)) {
              continue;
            }
          }
          const srcHint = detectCandidateLanguageHint(
            [src?.language, src?.lang, src?.audio, src?.label, src?.name, src?.title, decSubOrDub]
              .filter(Boolean)
              .join(' '),
            expectedOrigLang
          );
          const srcHeaders =
            src?.headers && typeof src.headers === 'object'
              ? (src.headers as Record<string, string>)
              : topCustomHeaders;
          const srcRef = srcHeaders?.Referer || srcHeaders?.referer || ref;
          const isMp4Url = /\.mp4(\?|$)/i.test(u) || src?.type === 'mp4';
          const isOtherDub = srcHint.action === 'block';
          const isEnDub = Boolean(spec.isDubFallback || srcHint.action === 'dub');
          extractedUrls.push({
            rawUrl: u,
            referer: srcRef,
            customHeaders: srcHeaders,
            label: String(src?.quality || src?.label || '720p'),
            providerTag: spec.providerTag,
            isDubFallback: isEnDub,
            isOtherDubFallback: isOtherDub,
            dubLang: isOtherDub ? srcHint.dubLang : isEnDub ? 'en' : undefined,
            isOrigHint: Boolean(!spec.isDubFallback && srcHint.action === 'orig'),
            isCamRelease: isCamReleaseHint(
              [src?.quality, src?.label, src?.name, src?.title, u].filter(Boolean).join(' ')
            ),
            streamKind: isMp4Url ? 'mp4' : 'hls',
            codecHint: String(src?.codecName || src?.codec || ''),
          });
        }

        const nestedStream = dec?.data?.stream;
        const nestedPlaylist = nestedStream?.playlist;
        if (typeof nestedPlaylist === 'string' && nestedPlaylist.startsWith('http')) {
          extractedUrls.push({
            rawUrl: nestedPlaylist,
            referer: ref,
            customHeaders: topCustomHeaders,
            label: '1080p',
            providerTag: spec.providerTag,
            isDubFallback: spec.isDubFallback,
            dubLang: spec.isDubFallback ? 'en' : undefined,
            streamKind: 'hls',
          });
        }

        const nestedQualities = nestedStream?.qualities;
        if (nestedQualities && typeof nestedQualities === 'object') {
          for (const [qKey, qObj] of Object.entries<any>(nestedQualities)) {
            const qUrl = typeof qObj?.url === 'string' ? qObj.url.trim() : '';
            if (!qUrl.startsWith('http')) continue;
            const isHakuna = /\.hakunaymatata\.com/i.test(qUrl);
            const qHeaders =
              qObj?.headers && typeof qObj.headers === 'object'
                ? (qObj.headers as Record<string, string>)
                : undefined;
            const qRef = isHakuna
              ? 'none'
              : qHeaders?.Referer || qHeaders?.referer || ref;
            const isMp4 = qObj?.type === 'mp4' || /\.mp4(\?|$)/i.test(qUrl);
            extractedUrls.push({
              rawUrl: qUrl,
              referer: qRef,
              customHeaders: qHeaders,
              label: /^\d+$/.test(qKey) ? `${qKey}p` : String(qKey || '720p'),
              providerTag: spec.providerTag,
              isDubFallback: spec.isDubFallback,
              dubLang: spec.isDubFallback ? 'en' : undefined,
              streamKind: isMp4 ? 'mp4' : 'hls',
              codecHint: String(qObj?.codecName || ''),
              omitUa: isHakuna,
            });
          }
        }
      } catch {
        // ignore individual endpoint timeout
      }
    })
  );

  // Self-healing: if endpoint domain/secret rotated mid-session, force-refresh runtime config and retry once
  if (!forceConfigRefresh && extractedUrls.length === 0 && !anyRawResponseOk) {
    return fetchVidNestDirectHlsStreams({
      ...params,
      forceConfigRefresh: true,
    });
  }

  const seenUrls = new Set<string>();
  const uniqueCandidates = extractedUrls.filter((c) => {
    const clean = c.rawUrl.split('#')[0];
    if (seenUrls.has(clean)) return false;
    seenUrls.add(clean);
    return true;
  });

  if (uniqueCandidates.length === 0) return [];

  const verifiedList = await Promise.all(
    uniqueCandidates.map(async (cand) => {
      if (cand.streamKind === 'mp4') {
        const vm = await verifyDirectMp4Stream({
          rawUrl: cand.rawUrl,
          label: cand.label,
          refererUrl: cand.referer,
          omitUa: cand.omitUa,
          expectedOrigLang,
          mediaType,
          codecHint: cand.codecHint,
          expectedMovieMeta,
        });
        if (!vm) return null;
        return {
          cleanUrl: vm.cleanUrl,
          qualityLabel: vm.qualityLabel,
          latencyMs: vm.latencyMs,
          resolutionScore: vm.resolutionScore,
          langScore: cand.isOtherDubFallback
            ? Math.min(vm.langScore, -50)
            : cand.isDubFallback
            ? Math.min(vm.langScore, -10)
            : cand.isOrigHint && vm.langScore >= 0
            ? Math.max(vm.langScore, 24)
            : vm.langScore,
          dubLang: cand.isOtherDubFallback
            ? cand.dubLang || vm.dubLang
            : cand.isDubFallback
            ? 'en'
            : vm.dubLang,
          isHevcOnly: vm.isHevcOnly,
          isCamRelease: Boolean(cand.isCamRelease),
          durationMismatchWarning: vm.durationMismatchWarning,
          referer: vm.referer,
          omitUa: vm.omitUa,
          kind: 'mp4' as const,
          providerTag: cand.providerTag,
        };
      }

      let effectiveReferer = cand.referer;
      let v = await verifyDirectM3u8Stream(
        { label: cand.label, rawUrl: cand.rawUrl },
        effectiveReferer,
        expectedOrigLang,
        mediaType,
        expectedMovieMeta
      );

      // Some upstream CDNs require VidNest's Cloudflare Worker proxy with custom headers
      if (!v && cand.customHeaders && Object.keys(cand.customHeaders).length > 0 && !cand.rawUrl.includes('workers.dev/')) {
        const hdrJson = encodeURIComponent(JSON.stringify(cand.customHeaders));
        const workerBase = cfg.workers[0] || DEFAULT_VIDNEST_CONFIG.workers[0];
        const proxiedUrl = `${workerBase}/proxy?url=${encodeURIComponent(cand.rawUrl)}&headers=${hdrJson}`;
        effectiveReferer = 'https://vidnest.fun/';
        v = await verifyDirectM3u8Stream(
          { label: cand.label, rawUrl: proxiedUrl },
          effectiveReferer,
          expectedOrigLang,
          mediaType,
          expectedMovieMeta
        );
      }

      if (!v) return null;
      return {
        ...v,
        referer: effectiveReferer,
        omitUa: false,
        kind: 'hls' as const,
        providerTag: cand.providerTag,
        isCamRelease: Boolean(cand.isCamRelease),
        langScore: cand.isOtherDubFallback
          ? Math.min(v.langScore, -50)
          : cand.isDubFallback
          ? Math.min(v.langScore, -10)
          : cand.isOrigHint && v.langScore >= 0
          ? Math.max(v.langScore, 24)
          : v.langScore,
        dubLang: cand.isOtherDubFallback
          ? cand.dubLang || v.dubLang
          : cand.isDubFallback
          ? 'en'
          : v.dubLang,
      };
    })
  );

  const live = verifiedList.filter((x): x is NonNullable<typeof x> => Boolean(x));
  return live.map((item, idx) => ({
    title: `مصدر مباشر · ${item.qualityLabel}`,
    url: buildStreamProxyUrl(item.kind, item.cleanUrl, item.referer, item.omitUa),
    sourceType: 'video',
    subtitleLabel,
    providerName: item.providerTag,
    isBackup: idx > 0,
    supportsSubtitles: true,
    latencyMs: item.latencyMs,
    resolutionScore: item.resolutionScore,
    langScore: item.langScore,
    dubLang: item.dubLang,
    isHevcOnly: item.isHevcOnly,
    isCamRelease: item.isCamRelease,
    durationMismatchWarning: item.durationMismatchWarning,
  }));
}

async function findArabicArchiveOrgStreams(params: {
  title: string;
  mediaType: MediaType;
  episodeNumber: number;
  subtitleLabel: string;
  tracker?: UpstreamProbeTracker;
}): Promise<Array<WebSourceLink & { resolutionScore?: number }>> {
  const { title, mediaType, episodeNumber, subtitleLabel, tracker } = params;
  const cleanTitle = title
    .replace(/\s*\(\d{4}\)\s*/g, ' ')
    .replace(/\b(?:مسلسل|فيلم|فلم|كرتون)\b/gi, ' ')
    .trim();
  if (!cleanTitle) return [];

  const noHamza = stripArabicDiacriticsAndHamzaKeepTa(cleanTitle);
  const rawTokens = tokenizeCoreArabicTitle(cleanTitle);
  if (rawTokens.length === 0) return [];
  const arStopwords = new Set([
    'في',
    'من',
    'على',
    'علي',
    'عن',
    'مع',
    'الى',
    'إلى',
    'لن',
    'لم',
    'لا',
    'ما',
    'ان',
    'أن',
    'يا',
    'كل',
  ]);
  const distinctiveTokens = rawTokens.filter((t) => !arStopwords.has(t));
  const tokens = (distinctiveTokens.length >= 2 ? distinctiveTokens : rawTokens).slice(0, 4);

  const expandTokenVariants = (tok: string): string[] => {
    const vars = new Set<string>([tok]);
    if (tok.startsWith('ا')) {
      vars.add('أ' + tok.slice(1));
      vars.add('إ' + tok.slice(1));
    }
    if (tok.endsWith('ي')) vars.add(tok.slice(0, -1) + 'ى');
    if (tok.endsWith('ى')) vars.add(tok.slice(0, -1) + 'ي');
    if (tok.endsWith('ه')) vars.add(tok.slice(0, -1) + 'ة');
    if (tok.endsWith('ة')) vars.add(tok.slice(0, -1) + 'ه');
    return Array.from(vars);
  };

  const ua =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36';
  const luceneTokens = tokens.map((t) => {
    const v = expandTokenVariants(t);
    return v.length > 1 ? `(${v.join(' OR ')})` : v[0];
  });
  const searchUrl = `https://archive.org/advancedsearch.php?q=${encodeURIComponent(
    `mediatype:movies AND (${luceneTokens.join(' AND ')})`
  )}&fl[]=identifier,title&rows=10&output=json`;

  const searchJson = await fetchJsonSafe(searchUrl, 4500);
  if (!searchJson) {
    if (tracker) tracker.hadUpstreamError = true;
    return [];
  }
  if (tracker) tracker.respondedCount++;
  const docs: any[] = Array.isArray(searchJson?.response?.docs) ? searchJson.response.docs : [];
  const matchingDocs = docs
    .filter((d) => {
      const docTitle = String(d?.title || '');
      if (!docTitle || /كتاب|رواية|روايه|صوتي/i.test(docTitle)) return false;
      const ov = computeArabicTitleOverlap(noHamza, docTitle);
      return ov.ratio >= 0.65;
    })
    .slice(0, 3);
  if (matchingDocs.length === 0) return [];

  const epPad = String(episodeNumber).padStart(2, '0');
  const epRegexes = [
    new RegExp(`(?:^|\\D)0?${episodeNumber}(?:\\D|$)`),
    new RegExp(`ep\\s*0?${episodeNumber}\\b`, 'i'),
    new RegExp(`(?:الحلقة|حلقة|e)\\s*0?${episodeNumber}\\b`, 'i'),
    new RegExp(epPad),
  ];

  // Fetch metadata for top candidates concurrently instead of sequentially
  const metas = await Promise.all(
    matchingDocs.map(async (doc) => {
      const id = String(doc.identifier || '').trim();
      if (!id) return null;
      const meta = await fetchJsonSafe(
        `https://archive.org/metadata/${encodeURIComponent(id)}`,
        5000
      );
      const files: any[] = Array.isArray(meta?.files) ? meta.files : [];
      const videoFiles = files.filter(
        (f) => typeof f?.name === 'string' && /\.mp4$/i.test(f.name) && f.source !== 'metadata'
      );
      if (videoFiles.length === 0) return null;

      let chosenFile: any = null;
      if (mediaType === 'movie' || videoFiles.length === 1) {
        chosenFile = videoFiles[0];
      } else {
        for (const re of epRegexes) {
          const hit = videoFiles.find((f) => re.test(String(f.name)));
          if (hit) {
            chosenFile = hit;
            break;
          }
        }
      }
      if (!chosenFile?.name) return null;
      return { id, fileName: String(chosenFile.name), totalMp4: videoFiles.length };
    })
  );

  const candidates = metas
    .filter((x): x is { id: string; fileName: string; totalMp4: number } => Boolean(x))
    .sort((a, b) => b.totalMp4 - a.totalMp4);

  for (const cand of candidates) {
    const rawMp4 = `https://archive.org/download/${encodeURIComponent(cand.id)}/${cand.fileName
      .split('/')
      .map((seg: string) => encodeURIComponent(seg))
      .join('/')}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const t0 = Date.now();
        const headRes = await fetch(rawMp4, {
          signal: AbortSignal.timeout(6500),
          headers: { 'User-Agent': ua, Accept: '*/*', Range: 'bytes=0-131071' },
        });
        if (!headRes.ok && headRes.status !== 206) {
          if (headRes.status >= 500 && attempt === 0) continue;
          break;
        }
        const buf = Buffer.from(await headRes.arrayBuffer());
        if (buf.length < 4096) break;
        const probe = probeBufferAudioAndVideo(buf);
        const h = probe.videoHeight || 480;
        const qLabel = h >= 1080 ? '1080p' : h >= 720 ? '720p' : `${h}p`;
        return [
          {
            title: `الأرشيف المباشر · ${qLabel}`,
            url: buildStreamProxyUrl('mp4', rawMp4, 'none'),
            sourceType: 'video',
            subtitleLabel,
            providerName: 'NYXO Arabic Archive',
            isBackup: false,
            supportsSubtitles: false,
            latencyMs: Math.max(1, Date.now() - t0),
            resolutionScore: h,
          },
        ];
      } catch {
        // retry once on timeout
      }
    }
  }
  return [];
}

let cachedLarozaOrigin: { origin: string; expiresAt: number } | null = null;

async function getLiveLarozaOrigin(forceRefresh = false): Promise<string> {
  if (!forceRefresh && cachedLarozaOrigin && cachedLarozaOrigin.expiresAt > Date.now()) {
    return cachedLarozaOrigin.origin;
  }
  const UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36';
  try {
    const res = await fetch('https://laroza.makeup/', {
      signal: AbortSignal.timeout(4500),
      headers: { 'User-Agent': UA, Accept: 'text/html' },
      redirect: 'follow',
    });
    if (res.ok) {
      const html = await res.text().catch(() => '');
      const candidates = Array.from(
        html.matchAll(/https:\/\/[a-z0-9.-]*laroza[a-z0-9.-]*/gi)
      ).map((m) => m[0]);
      if (/laroza/i.test(res.url)) candidates.unshift(res.url);
      for (const raw of candidates) {
        try {
          const parsed = parseSafeExternalHttpUrl(raw);
          if (parsed && /laroza/i.test(parsed.hostname) && !/laroza\.makeup$/i.test(parsed.hostname)) {
            const origin = parsed.origin;
            cachedLarozaOrigin = { origin, expiresAt: Date.now() + 30 * 60 * 1000 };
            return origin;
          }
        } catch {
          // ignore malformed origin candidate
        }
      }
    }
  } catch {
    // fallback to known mirror
  }
  const fallback = 'https://laroza1.asia';
  cachedLarozaOrigin = { origin: fallback, expiresAt: Date.now() + 10 * 60 * 1000 };
  return fallback;
}

export function extractLarozaVideoCardsFromHtml(
  html: string,
  origin: string
): Array<{ title: string; url: string; vid: string }> {
  const out: Array<{ title: string; url: string; vid: string }> = [];
  const seenVid = new Set<string>();
  const originHost = (() => {
    try {
      return new URL(origin).hostname;
    } catch {
      return 'laroza1.asia';
    }
  })();

  for (const m of html.matchAll(
    /<a\b([^>]*href=["']([^"']*video\.php\?vid=([a-z0-9_-]+)[^"']*)["'][^>]*)>([\s\S]*?)<\/a>/gi
  )) {
    const attrs = m[1] || '';
    const rawHref = (m[2] || '').trim();
    const vid = (m[3] || '').trim();
    const innerHtml = m[4] || '';
    if (!vid || seenVid.has(vid)) continue;

    let absUrl = '';
    try {
      const parsed = new URL(rawHref, origin);
      if (!/laroza/i.test(parsed.hostname) && parsed.hostname !== originHost) continue;
      absUrl = parsed.toString();
    } catch {
      continue;
    }

    const attrTitle = attrs.match(/\btitle=(["'])(.*?)\1/i)?.[2] || '';
    const innerText = innerHtml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const title = decodeHtmlEntities(attrTitle || innerText).trim();
    if (!title) continue;

    seenVid.add(vid);
    out.push({ title, url: absUrl, vid });
  }
  return out;
}

async function findArabicLarozaHlsSources(params: {
  title: string;
  mediaType: MediaType;
  seasonNumber: number;
  episodeNumber: number;
  subtitleLabel: string;
  tracker?: UpstreamProbeTracker;
}): Promise<Array<WebSourceLink & { resolutionScore?: number }>> {
  const { title, mediaType, seasonNumber, episodeNumber, subtitleLabel, tracker } = params;
  const cleanTitle = title.replace(/\s*\(\d{4}\)\s*/g, '').trim();
  if (!cleanTitle) return [];

  const origin = await getLiveLarozaOrigin();
  const UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36';
  const headers = { 'User-Agent': UA, Referer: `${origin}/` };

  const variants = buildMySeedSearchVariants(cleanTitle, mediaType, seasonNumber);
  const searchQueries =
    mediaType === 'movie'
      ? variants.slice(0, 2)
      : Array.from(new Set([`${variants[0] || cleanTitle} الحلقة ${episodeNumber}`, ...variants.slice(0, 2)])).slice(
          0,
          3
        );

  const searchHtmls = await Promise.all(
    searchQueries.map((q) =>
      fetchTextWithRetry(`${origin}/search.php?keywords=${encodeURIComponent(q)}`, headers, 6500)
    )
  );
  if (searchHtmls.some((h) => Boolean(h))) {
    if (tracker) tracker.respondedCount++;
  } else {
    if (tracker) tracker.hadUpstreamError = true;
    return [];
  }

  const allCards: Array<{ title: string; url: string; vid: string }> = [];
  const seenVids = new Set<string>();
  for (const html of searchHtmls) {
    if (!html) continue;
    for (const card of extractLarozaVideoCardsFromHtml(html, origin)) {
      if (seenVids.has(card.vid)) continue;
      seenVids.add(card.vid);
      if (isStrictArabicWorkMatch(cleanTitle, card.title, mediaType, seasonNumber)) {
        allCards.push(card);
      }
    }
  }
  if (allCards.length === 0) return [];

  let targetCard: { title: string; url: string; vid: string } | null = null;
  if (mediaType === 'movie') {
    targetCard = allCards[0];
  } else {
    targetCard =
      allCards.find((c) => matchesEpisodeNumber(normalizeArabicText(c.title), episodeNumber)) || null;
    if (!targetCard) {
      // Inspect a matching episode's page for sibling episode cards (Laroza shows the series episode list on video.php)
      const sampleHtml = await fetchTextWithRetry(allCards[0].url, headers, 6500);
      if (sampleHtml) {
        const siblingCards = extractLarozaVideoCardsFromHtml(sampleHtml, origin).filter((c) =>
          isStrictArabicWorkMatch(cleanTitle, c.title, mediaType, seasonNumber)
        );
        targetCard =
          siblingCards.find((c) => matchesEpisodeNumber(normalizeArabicText(c.title), episodeNumber)) ||
          null;
      }
    }
  }
  if (!targetCard) return [];

  const playUrl = `${origin}/play.php?vid=${encodeURIComponent(targetCard.vid)}`;
  const playHtml = await fetchTextWithRetry(playUrl, { 'User-Agent': UA, Referer: targetCard.url }, 8000);
  if (!playHtml) return [];

  const embedUrls = Array.from(
    new Set(
      Array.from(playHtml.matchAll(/data-embed-url=["']([^"']+)["']/gi))
        .map((m) => (m[1] || '').trim())
        .filter((u) => {
          const safe = parseSafeExternalHttpUrl(u);
          if (!safe) return false;
          return /(?:okhd|film77|vidoba|mp4plus|anafast|vidspeed|okprime|ok\.ru|vk\.com)/i.test(
            safe.hostname
          );
        })
    )
  ).slice(0, 4);

  if (embedUrls.length === 0) return [];

  const results: Array<WebSourceLink & { resolutionScore?: number }> = [];
  const seenStreamUrls = new Set<string>();

  await Promise.all(
    embedUrls.map(async (embedUrl) => {
      try {
        if (/ok\.ru\/videoembed/i.test(embedUrl)) {
          const okStreams = await resolveOkRuDirectStreams({
            embedUrl,
            subtitleLabel,
            expectedOrigLang: 'ar',
            mediaType,
          });
          for (const s of okStreams) {
            if (!seenStreamUrls.has(s.url)) {
              seenStreamUrls.add(s.url);
              results.push(s);
            }
          }
          return;
        }

        const embedOrigin = `${new URL(embedUrl).origin}/`;
        const embedHtml = await fetchTextWithRetry(
          embedUrl,
          { 'User-Agent': UA, Referer: playUrl },
          6000
        );
        if (!embedHtml) return;

        const unpacked = `${embedHtml}\n${unpackDeanEdwardsPacker(embedHtml)}`;
        const m3u8Matches = Array.from(
          unpacked.matchAll(/https?:\/\/[^\s"'<>\\]+\.m3u8[^\s"'<>\\]*/gi)
        ).map((m) => m[0]);

        for (const rawM3u8 of Array.from(new Set(m3u8Matches)).slice(0, 2)) {
          if (seenStreamUrls.has(rawM3u8)) continue;
          const verified = await verifyDirectM3u8Stream(
            { label: '1080p', rawUrl: rawM3u8 },
            embedOrigin,
            '',
            mediaType
          );
          if (!verified) continue;
          seenStreamUrls.add(verified.cleanUrl);
          results.push({
            title: `المصدر العربي السريع · ${verified.qualityLabel}`,
            url: buildStreamProxyUrl('hls', verified.cleanUrl, embedOrigin),
            sourceType: 'video',
            subtitleLabel,
            providerName: 'NYXO Arabic Laroza HLS',
            isBackup: false,
            supportsSubtitles: false,
            latencyMs: verified.latencyMs,
            resolutionScore: verified.resolutionScore,
          });
          break;
        }
      } catch {
        // ignore single embed failure
      }
    })
  );

  return results;
}

const DUB_LANG_ARABIC_LABEL: Record<string, string> = {
  en: 'دبلجة إنجليزية',
  fr: 'دبلجة فرنسية',
  es: 'دبلجة إسبانية',
  hi: 'دبلجة هندية',
  de: 'دبلجة ألمانية',
  it: 'دبلجة إيطالية',
  pt: 'دبلجة برتغالية',
  ru: 'دبلجة روسية',
  tr: 'دبلجة تركية',
  pl: 'دبلجة بولندية',
};

export function mergeVerifiedDirectStreams(
  streams: Array<
    WebSourceLink & {
      resolutionScore?: number;
      langScore?: number;
      dubLang?: string;
      isHevcOnly?: boolean;
      isCamRelease?: boolean;
      durationMismatchWarning?: boolean;
    }
  >
): WebSourceLink[] {
  if (streams.length === 0) return [];

  const deduped: Array<
    WebSourceLink & {
      resolutionScore?: number;
      langScore?: number;
      dubLang?: string;
      isHevcOnly?: boolean;
      isCamRelease?: boolean;
      durationMismatchWarning?: boolean;
    }
  > = [];
  const seenUrls = new Set<string>();
  for (const s of streams) {
    if (s.sourceType !== 'video' || !s.url) continue;
    if (seenUrls.has(s.url)) continue;
    seenUrls.add(s.url);
    deduped.push(s);
  }
  if (deduped.length === 0) return [];

  const getLangTier = (score?: number): number => {
    const s = score ?? 10;
    if (s <= -40) return -1; // Other-language dub fallback — kept last so users still have choices
    if (s < 0) return 0; // English dub fallback — behind original/undetermined audio
    if (s >= 20) return 2; // Confirmed original language
    return 1; // Undetermined / multi-audio with original / clean audio
  };

  deduped.sort((a, b) => {
    // Original language beats undetermined, which beats English dub, which beats other-language dubs
    const tierDiff = getLangTier(b.langScore) - getLangTier(a.langScore);
    if (tierDiff !== 0) return tierDiff;
    // Streams matching expected movie runtime rank ahead of borderline-duration mismatches
    const durA = a.durationMismatchWarning ? 1 : 0;
    const durB = b.durationMismatchWarning ? 1 : 0;
    if (durA !== durB) return durA - durB;
    // Clean digital releases always beat CAM/theater recordings within the same language tier
    const camA = a.isCamRelease ? 1 : 0;
    const camB = b.isCamRelease ? 1 : 0;
    if (camA !== camB) return camA - camB;
    // Universally browser-playable H.264 streams beat HEVC-only streams
    const hevcA = a.isHevcOnly ? 1 : 0;
    const hevcB = b.isHevcOnly ? 1 : 0;
    if (hevcA !== hevcB) return hevcA - hevcB;
    // Highest known resolution ranks first within the same language tier
    const resDiff = (b.resolutionScore || 0) - (a.resolutionScore || 0);
    if (resDiff !== 0) return resDiff;
    const cleanLangA = (a.langScore ?? 10) <= 2 ? 0 : 1;
    const cleanLangB = (b.langScore ?? 10) <= 2 ? 0 : 1;
    if (cleanLangB !== cleanLangA) return cleanLangB - cleanLangA;
    const aIsHls = a.url.startsWith('/api/stream/hls') ? 1 : 0;
    const bIsHls = b.url.startsWith('/api/stream/hls') ? 1 : 0;
    if (bIsHls !== aIsHls) return bIsHls - aIsHls;
    return (a.latencyMs || 9999) - (b.latencyMs || 9999);
  });

  return deduped
    .slice(0, 12)
    .map(
      (
        {
          resolutionScore: _r,
          langScore,
          dubLang,
          isHevcOnly: _h,
          isCamRelease,
          durationMismatchWarning: _d,
          ...item
        },
        idx
      ) => {
        const qualPart = item.title.split('·')[1]?.trim() || 'HD';
        const tags: string[] = [];
        if ((langScore ?? 0) <= -40) {
          const dubLabel = (dubLang && DUB_LANG_ARABIC_LABEL[dubLang]) || 'دبلجة';
          tags.push(`(${dubLabel})`);
        } else if ((langScore ?? 0) < 0) {
          tags.push('(دبلجة إنجليزية)');
        }
        if (isCamRelease) tags.push('(تصوير سينما)');
        const tagSuffix = tags.length > 0 ? ` ${tags.join(' ')}` : '';
        return {
          ...item,
          isBackup: idx > 0,
          title:
            idx === 0
              ? `المصدر الأفضل · ${qualPart}${tagSuffix}`
              : `مصدر بديل ${idx} · ${qualPart}${tagSuffix}`,
        };
      }
    );
}

export interface FindWatchSourcesParams {
  title: string;
  mediaType: MediaType;
  imdbId: string;
  tmdbId?: string;
  externalId?: string;
  anilistId?: number;
  anilistEpisode?: number;
  seasonNumber: number;
  episodeNumber: number;
  subtitleLanguage: string;
  preferredLang?: string;
  isArabicOrigin?: boolean;
  originalLanguage?: string;
}

export interface WatchSourcesResult {
  sources: WebSourceLink[];
  upstreamFailed: boolean;
  fromCache?: boolean;
}

const sourcesResponseCache = new Map<string, { value: WebSourceLink[]; expiresAt: number }>();
const lastGoodSourcesByTitle = new Map<string, { sources: WebSourceLink[]; updatedAt: number }>();
const sourcesInFlight = new Map<string, Promise<WatchSourcesResult>>();

export function buildTitleSourcesCacheKey(params: {
  title: string;
  mediaType: MediaType;
  imdbId?: string;
  tmdbId?: string;
  externalId?: string;
  anilistId?: number;
  anilistEpisode?: number;
  seasonNumber: number;
  episodeNumber: number;
}): string {
  const ext = (params.externalId || '').trim();
  const rawImdb = (params.imdbId || (/^tt\d+$/i.test(ext) ? ext : '')).trim().toLowerCase();
  const rawTmdb = (params.tmdbId || (/^tmdb_\d+$/i.test(ext) ? ext.replace(/^tmdb_/i, '') : '')).trim();
  const rawAnilist =
    params.anilistId ||
    (/^anilist_\d+$/i.test(ext) ? parseInt(ext.replace(/^anilist_/i, ''), 10) : 0);
  const titleId =
    rawImdb ||
    (rawTmdb ? `tmdb_${rawTmdb}` : '') ||
    (rawAnilist ? `anilist_${rawAnilist}` : '') ||
    ext.toLowerCase() ||
    normalizeArabicText(params.title || '') ||
    params.title.trim().toLowerCase();
  const epScope =
    params.mediaType === 'movie'
      ? 'movie'
      : `${params.mediaType}:s${params.seasonNumber}:e${params.anilistEpisode || params.episodeNumber}`;
  return `${titleId}::${epScope}`;
}

function reallowProxyStreamUrls(sources: WebSourceLink[]): void {
  for (const s of sources) {
    if (!s.url || !s.url.startsWith('/api/stream/')) continue;
    try {
      const parsed = new URL(s.url, 'http://localhost');
      const target = parsed.searchParams.get('url');
      if (target) registerAllowedStreamUrl(target);
    } catch {
      // ignore malformed URL
    }
  }
}

export function clearTitleSourcesCacheForTest(): void {
  sourcesResponseCache.clear();
  lastGoodSourcesByTitle.clear();
  sourcesInFlight.clear();
}

export async function findWatchSourcesWithStatus(
  params: FindWatchSourcesParams,
  options?: {
    retryBackoffMs?: number;
    fetcher?: (p: FindWatchSourcesParams) => Promise<{ sources: WebSourceLink[]; upstreamFailed: boolean }>;
    bypassShortCache?: boolean;
  }
): Promise<WatchSourcesResult> {
  const titleKey = buildTitleSourcesCacheKey(params);
  const cacheKey = [
    titleKey,
    params.imdbId || '',
    params.tmdbId || '',
    params.externalId || '',
    params.anilistId || '',
    params.anilistEpisode || '',
    params.subtitleLanguage,
  ].join('::');

  const isCustomRunner = Boolean(options?.fetcher);
  if (!isCustomRunner && !options?.bypassShortCache) {
    const cached = sourcesResponseCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now() && cached.value.length > 0) {
      reallowProxyStreamUrls(cached.value);
      return { sources: cached.value, upstreamFailed: false, fromCache: true };
    }
    const existingFlight = sourcesInFlight.get(cacheKey);
    if (existingFlight) {
      return existingFlight;
    }
  }

  const runLiveAttempt =
    options?.fetcher || ((p: FindWatchSourcesParams) => _findWatchSourcesForEpisodeWithMeta(p));
  const backoffMs = options?.retryBackoffMs ?? 600;

  const execute = async (): Promise<WatchSourcesResult> => {
    let attemptResult: { sources: WebSourceLink[]; upstreamFailed: boolean };
    try {
      attemptResult = await runLiveAttempt(params);
    } catch {
      attemptResult = { sources: [], upstreamFailed: true };
    }

    // Retry once after short backoff whenever the live attempt yields zero sources
    if (attemptResult.sources.length === 0) {
      if (backoffMs > 0) {
        await new Promise((r) => setTimeout(r, backoffMs));
      }
      try {
        const retryResult = await runLiveAttempt(params);
        if (retryResult.sources.length > 0) {
          attemptResult = retryResult;
        } else {
          attemptResult = {
            sources: [],
            upstreamFailed: attemptResult.upstreamFailed || retryResult.upstreamFailed,
          };
        }
      } catch {
        attemptResult = { sources: [], upstreamFailed: true };
      }
    }

    const lastGood = lastGoodSourcesByTitle.get(titleKey);
    const fresh = attemptResult.sources;

    if (fresh.length > 0) {
      // If upstream returned fewer sources than last known good list for this title, preserve last-good list
      if (lastGood && fresh.length < lastGood.sources.length) {
        reallowProxyStreamUrls(lastGood.sources);
        if (!isCustomRunner) {
          setBoundedMap(
            sourcesResponseCache,
            cacheKey,
            { value: lastGood.sources, expiresAt: Date.now() + 4 * 60_000 },
            350
          );
        }
        return { sources: lastGood.sources, upstreamFailed: false, fromCache: true };
      }

      setBoundedMap(lastGoodSourcesByTitle, titleKey, { sources: fresh, updatedAt: Date.now() }, 500);
      if (!isCustomRunner) {
        setBoundedMap(
          sourcesResponseCache,
          cacheKey,
          { value: fresh, expiresAt: Date.now() + 4 * 60_000 },
          350
        );
      }
      return { sources: fresh, upstreamFailed: false, fromCache: false };
    }

    // Transient zero / upstream failure fallback to last known good sources for this title ID
    if (lastGood && lastGood.sources.length > 0) {
      reallowProxyStreamUrls(lastGood.sources);
      return { sources: lastGood.sources, upstreamFailed: false, fromCache: true };
    }

    return {
      sources: [],
      upstreamFailed: attemptResult.upstreamFailed,
      fromCache: false,
    };
  };

  if (isCustomRunner) {
    return execute();
  }

  const workPromise = execute();
  sourcesInFlight.set(cacheKey, workPromise);
  try {
    return await workPromise;
  } finally {
    sourcesInFlight.delete(cacheKey);
  }
}

export async function findWatchSourcesForEpisode(params: FindWatchSourcesParams): Promise<WebSourceLink[]> {
  const result = await findWatchSourcesWithStatus(params);
  return result.sources;
}

async function searchArabicUpstreamSources(params: {
  title: string;
  mediaType: MediaType;
  seasonNumber: number;
  episodeNumber: number;
  subtitleLanguage: string;
  imdbId: string;
  tmdbId: string;
}): Promise<{ sources: WebSourceLink[]; upstreamFailed: boolean }> {
  const { title, mediaType, seasonNumber, episodeNumber, subtitleLanguage } = params;
  let { imdbId, tmdbId } = params;
  const tracker: UpstreamProbeTracker = { respondedCount: 0, hadUpstreamError: false };
  const [mySeedRes, larozaRes, dmRes, archiveRes] = await Promise.allSettled([
    fetchMySeedArabicDirectStreams({
      title,
      mediaType,
      seasonNumber,
      episodeNumber,
      subtitleLabel: subtitleLanguage,
      tracker,
    }),
    findArabicLarozaHlsSources({
      title,
      mediaType,
      seasonNumber,
      episodeNumber,
      subtitleLabel: subtitleLanguage,
      tracker,
    }),
    findArabicDailymotionHlsSources({
      title,
      mediaType,
      seasonNumber,
      episodeNumber,
      tracker,
    }),
    findArabicArchiveOrgStreams({
      title,
      mediaType,
      episodeNumber,
      subtitleLabel: subtitleLanguage,
      tracker,
    }),
  ]);

  const mySeedStreams = mySeedRes.status === 'fulfilled' ? mySeedRes.value : [];
  const larozaStreams = larozaRes.status === 'fulfilled' ? larozaRes.value : [];
  const dailymotionStreams = dmRes.status === 'fulfilled' ? dmRes.value : [];
  const archiveStreams = archiveRes.status === 'fulfilled' ? archiveRes.value : [];
  if (
    mySeedRes.status === 'rejected' ||
    larozaRes.status === 'rejected' ||
    dmRes.status === 'rejected' ||
    archiveRes.status === 'rejected'
  ) {
    tracker.hadUpstreamError = true;
  }

  const arabicCombined = mergeVerifiedDirectStreams([
    ...mySeedStreams,
    ...larozaStreams,
    ...dailymotionStreams,
    ...archiveStreams,
  ]);
  if (arabicCombined.length > 0) {
    return { sources: arabicCombined, upstreamFailed: false };
  }

  // If primary Arabic CDNs miss, resolve TMDB ID dynamically if absent and check VidZee / VidNest Arabic-lang streams
  if (!tmdbId && !imdbId && title.trim()) {
    const tmdbAr = await lookupTmdbSearchFallback({
      query: title,
      preferType: mediaType,
      typeExplicit: true,
      allowArabicQuery: true,
    }).catch(() => null);
    if (tmdbAr) {
      if (tmdbAr.tmdbId) tmdbId = tmdbAr.tmdbId;
      if (tmdbAr.imdbId) imdbId = tmdbAr.imdbId;
    }
  }

  const fallbackId = tmdbId || imdbId;
  if (fallbackId) {
    const [vzRes, vnRes] = await Promise.allSettled([
      fetchVidZeeDirectHlsStreams({
        id: fallbackId,
        mediaType,
        seasonNumber,
        episodeNumber,
        subtitleLabel: subtitleLanguage,
        expectedOrigLang: 'ar',
      }),
      tmdbId
        ? fetchVidNestDirectHlsStreams({
            tmdbId,
            mediaType,
            seasonNumber,
            episodeNumber,
            subtitleLabel: subtitleLanguage,
            expectedOrigLang: 'ar',
          })
        : Promise.resolve([]),
    ]);
    const vzArabic = vzRes.status === 'fulfilled' ? vzRes.value : [];
    const vnArabic = vnRes.status === 'fulfilled' ? vnRes.value : [];
    if (vzRes.status === 'rejected' || vnRes.status === 'rejected') {
      tracker.hadUpstreamError = true;
    }
    const fallbackCombined = mergeVerifiedDirectStreams([...vzArabic, ...vnArabic]);
    if (fallbackCombined.length > 0) {
      return { sources: fallbackCombined, upstreamFailed: false };
    }
  }

  const upstreamFailed = Boolean(
    tracker.primaryArabicFailed || (tracker.hadUpstreamError && tracker.respondedCount === 0)
  );
  return { sources: [], upstreamFailed };
}

async function _findWatchSourcesForEpisodeWithMeta(
  params: FindWatchSourcesParams
): Promise<{ sources: WebSourceLink[]; upstreamFailed: boolean }> {
  const {
    title,
    mediaType,
    seasonNumber,
    episodeNumber,
    subtitleLanguage,
    isArabicOrigin,
  } = params;

  let imdbId = params.imdbId || '';
  let tmdbId = params.tmdbId || '';
  let resolvedAnilistId = params.anilistId;
  const externalId = (params.externalId || '').trim();
  if (!imdbId && /^tt\d+$/i.test(externalId)) {
    imdbId = externalId;
  }
  if (!tmdbId && /^tmdb_(\d+)$/i.test(externalId)) {
    tmdbId = externalId.replace(/^tmdb_/i, '');
  }
  if (!resolvedAnilistId && /^anilist_(\d+)$/i.test(externalId)) {
    resolvedAnilistId = parseInt(externalId.replace(/^anilist_/i, ''), 10);
  }

  const hasArabicTitle = hasArabicScript(title);
  const explicitArabicSub =
    /النسخة الأصلية\s*\(\s*عربي\s*\)|عربي\s*أصلي|Original\s*\(\s*Arabic\s*\)/i.test(
      subtitleLanguage || ''
    );
  const normalizedExplicitOrigLang = String(params.originalLanguage || '').trim().toLowerCase();
  const isArabic =
    isArabicOrigin === true ||
    normalizedExplicitOrigLang === 'ar' ||
    (isArabicOrigin !== false &&
      (!normalizedExplicitOrigLang || normalizedExplicitOrigLang === 'ar') &&
      (explicitArabicSub || (!imdbId && !tmdbId && !resolvedAnilistId && hasArabicTitle)));

  // Legacy card fallback: resolve IMDb/TMDB dynamically when old library items lack IDs
  if (!isArabic && !imdbId && !tmdbId && title.trim()) {
    const imdbHit = await lookupImdbSuggestion(title, mediaType);
    if (imdbHit?.imdbId) imdbId = imdbHit.imdbId;
  }

  // Always verify TMDB ID from authoritative IMDb -> TMDB /find if we have imdbId (protects saved cards with corrupt Cinemeta moviedb_id like The Last of Us!)
  if (!isArabic && imdbId) {
    const verifiedTmdb = await lookupTmdbByImdbId(imdbId, mediaType);
    if (verifiedTmdb) {
      tmdbId = verifiedTmdb;
    }
  }

  if (!tmdbId && (imdbId || resolvedAnilistId)) {
    const resolved = await resolveTmdbId({
      imdbId,
      mediaType,
      anilistId: resolvedAnilistId,
    });
    tmdbId = resolved.tmdbId;
    if (!imdbId && resolved.imdbId) imdbId = resolved.imdbId;
  }

  const expectedOrigLang = isArabic
    ? 'ar'
    : await resolveExpectedOriginalLanguage({
        explicitLang: params.originalLanguage,
        mediaType,
        imdbId,
        tmdbId,
      });

  if (
    !isArabic &&
    !resolvedAnilistId &&
    (mediaType === 'anime' || (mediaType === 'movie' && expectedOrigLang === 'ja'))
  ) {
    const fribb = await lookupAnimeTmdbFromFribb({
      imdbId,
      tmdbId,
      tmdbSeason: seasonNumber,
    });
    if (fribb.anilistId) {
      resolvedAnilistId = fribb.anilistId;
    } else if (title.trim()) {
      const al = await lookupAniListAnime({ title });
      if (al?.id) resolvedAnilistId = al.id;
    }
  }

  if (isArabic || expectedOrigLang === 'ar') {
    return searchArabicUpstreamSources({
      title,
      mediaType,
      seasonNumber,
      episodeNumber,
      subtitleLanguage,
      imdbId,
      tmdbId,
    });
  }

  // Foreign movies, TV series, anime, cartoon: 100% direct verified HLS/MP4 (ZERO sandbox-blocked iframes)
  const primaryId = tmdbId || imdbId;
  if (!primaryId && !resolvedAnilistId) {
    if (hasArabicTitle && title.trim()) {
      return searchArabicUpstreamSources({
        title,
        mediaType,
        seasonNumber,
        episodeNumber,
        subtitleLanguage,
        imdbId,
        tmdbId,
      });
    }
    return { sources: [], upstreamFailed: false };
  }

  const expectedMovieMeta =
    mediaType === 'movie'
      ? await resolveExpectedMovieMeta({ mediaType, imdbId, tmdbId, title }).catch(() => null)
      : null;

  const [vzRes, vnRes, twoEmbedRes] = await Promise.allSettled([
    primaryId
      ? fetchVidZeeDirectHlsStreams({
          id: primaryId,
          mediaType,
          seasonNumber,
          episodeNumber,
          subtitleLabel: subtitleLanguage,
          expectedOrigLang,
          expectedMovieMeta,
        })
      : Promise.resolve([]),
    fetchVidNestDirectHlsStreams({
      tmdbId,
      anilistId: resolvedAnilistId,
      anilistEpisode: params.anilistEpisode || episodeNumber,
      mediaType,
      seasonNumber,
      episodeNumber,
      subtitleLabel: subtitleLanguage,
      expectedOrigLang,
      expectedMovieMeta,
    }),
    primaryId
      ? fetch2EmbedDirectHlsStreams({
          id: primaryId,
          mediaType,
          seasonNumber,
          episodeNumber,
          subtitleLabel: subtitleLanguage,
          expectedOrigLang,
          expectedMovieMeta,
        })
      : Promise.resolve([]),
  ]);

  const vzPrimary = vzRes.status === 'fulfilled' ? vzRes.value : [];
  const vnPrimary = vnRes.status === 'fulfilled' ? vnRes.value : [];
  const twoEmbedPrimary = twoEmbedRes.status === 'fulfilled' ? twoEmbedRes.value : [];
  const hadRejections =
    vzRes.status === 'rejected' ||
    vnRes.status === 'rejected' ||
    twoEmbedRes.status === 'rejected';

  let directStreams = mergeVerifiedDirectStreams([
    ...vnPrimary,
    ...vzPrimary,
    ...twoEmbedPrimary,
  ]);

  // Also query IMDb-keyed sources whenever primary TMDB lookup yielded fewer than 4 sources, and MERGE instead of replacing!
  if (directStreams.length < 4 && tmdbId && imdbId && tmdbId !== imdbId) {
    const [vzImdbRes, twoEmbedImdbRes] = await Promise.allSettled([
      fetchVidZeeDirectHlsStreams({
        id: imdbId,
        mediaType,
        seasonNumber,
        episodeNumber,
        subtitleLabel: subtitleLanguage,
        expectedOrigLang,
        expectedMovieMeta,
      }),
      fetch2EmbedDirectHlsStreams({
        id: imdbId,
        mediaType,
        seasonNumber,
        episodeNumber,
        subtitleLabel: subtitleLanguage,
        expectedOrigLang,
        expectedMovieMeta,
      }),
    ]);
    const vzImdb = vzImdbRes.status === 'fulfilled' ? vzImdbRes.value : [];
    const twoEmbedImdb = twoEmbedImdbRes.status === 'fulfilled' ? twoEmbedImdbRes.value : [];
    directStreams = mergeVerifiedDirectStreams([
      ...vnPrimary,
      ...vzPrimary,
      ...twoEmbedPrimary,
      ...vzImdb,
      ...twoEmbedImdb,
    ]);
  }

  if (directStreams.length === 0 && hasArabicTitle && title.trim()) {
    const arabicFallback = await searchArabicUpstreamSources({
      title,
      mediaType,
      seasonNumber,
      episodeNumber,
      subtitleLanguage,
      imdbId,
      tmdbId,
    });
    if (arabicFallback.sources.length > 0 || arabicFallback.upstreamFailed) {
      return arabicFallback;
    }
  }

  return {
    sources: directStreams,
    upstreamFailed: directStreams.length === 0 && hadRejections,
  };
}

function matchesPreferredSubtitleLang(trackLang: string, preferredLang: string): boolean {
  const raw = trackLang
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .trim()
    .toLowerCase();
  const pref = preferredLang.trim().toLowerCase();
  if (!raw) return false;
  if (pref === 'ar') {
    return /^(?:ar|ara|arabic)\b/.test(raw) || /(?:^|[\s_-])(?:العربية|عربي)(?:$|[\s_-])/.test(raw);
  }
  if (pref === 'en') return /^(en|eng|english)\b/.test(raw);
  if (pref === 'fr') return /^(fr|fre|fra|french|fran[cç]ais)\b/.test(raw);
  if (pref === 'es') return /^(es|spa|spanish|espa[nñ]ol)\b/.test(raw);
  if (pref === 'tr') return /^(tr|tur|turkish|t[uü]rk[cç]e)\b/.test(raw);
  return raw === pref || raw.startsWith(`${pref}-`) || raw.startsWith(`${pref}_`);
}

interface TimingSignature {
  quantiles: number[]; // [p05, p15, p30, p50, p70, p85]
  firstDialogueStart: number;
  lastDialogueEnd: number;
  dialogueCount: number;
}

function parseSubSec(raw: string): number {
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

const SUBTITLE_CREDIT_OR_PROMO_RE =
  /flickystream|tbcpl\.lol|watch free movies|opensubtitles|subscene|translate|sync(?:ed)?\s+by|شوتايم|تقدم|الموسم\s+الاول|الحلقة\s+الاولى|ترجمة|تعديل|تزامن|تنسيق|مترجم|شبكة|منتدى|https?:\/\/|www\.|@/i;

function isNonDialogueSubtitleCue(payload: string): boolean {
  const plain = payload
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه');
  if (SUBTITLE_CREDIT_OR_PROMO_RE.test(plain)) return true;
  const trimmed = payload.trim();
  // Pure SDH sound-effect or music-lyric cues (e.g. "[sighs]", "(door creaks)", "♪ ... ♪", "* ... *")
  if (/^(\[[^\]]+\]|\([^)]+\)|\*[^*]+\*|♪[^♪]*♪)$/.test(trimmed)) return true;
  if (/^[♪♫*]+\s|\s[♪♫*]+$/.test(trimmed)) return true;
  return false;
}

function analyzeSubtitleTrackStats(rawText: string): {
  validCount: number;
  arabicCount: number;
  replacementErrors: number;
  microCueRatio: number;
  timingSig: TimingSignature | null;
} {
  const text = rawText.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const replacementErrors = (text.match(/\uFFFD/g) || []).length;
  const blocks = text.split(/\n{2,}/);
  let validCount = 0;
  let arabicCount = 0;
  let microCues = 0;
  const dialogueStarts: number[] = [];
  let lastEnd = 0;

  for (const block of blocks) {
    if (isSubtitlePromoOrAdBlock(block)) {
      continue;
    }
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    const tIdx = lines.findIndex((l) => l.includes('-->'));
    if (tIdx === -1) continue;

    const [startRaw, endRest] = lines[tIdx].split('-->');
    if (!startRaw || !endRest) continue;
    const startSec = parseSubSec(startRaw);
    const endSec = parseSubSec(endRest.trim().split(/\s+/)[0]);

    const payload = cleanSubtitleCueText(lines.slice(tIdx + 1).join('\n')).replace(/\n+/g, ' ');
    if (!payload) continue;
    if (/^\d{2}\.\d{3}$/.test(payload) || /^https?:\/\//i.test(payload)) continue;

    validCount++;
    if (hasArabicScript(payload)) arabicCount++;
    const dur = endSec - startSec;
    if (dur < 0.22) microCues++;

    if (!isNonDialogueSubtitleCue(payload) && dur >= 0.25) {
      dialogueStarts.push(startSec);
      if (endSec > lastEnd) lastEnd = endSec;
    }
  }

  dialogueStarts.sort((a, b) => a - b);
  let timingSig: TimingSignature | null = null;
  if (dialogueStarts.length >= 10) {
    const pcts = [0.05, 0.15, 0.3, 0.5, 0.7, 0.85];
    const quantiles = pcts.map(
      (p) => dialogueStarts[Math.min(dialogueStarts.length - 1, Math.floor((dialogueStarts.length - 1) * p))]
    );
    timingSig = {
      quantiles,
      firstDialogueStart: dialogueStarts[0],
      lastDialogueEnd: lastEnd,
      dialogueCount: dialogueStarts.length,
    };
  }

  return {
    validCount,
    arabicCount,
    replacementErrors,
    microCueRatio: validCount > 0 ? microCues / validCount : 0,
    timingSig,
  };
}

const translatedVttCache = new Map<string, { vtt: string; expiresAt: number }>();
const naturalVttCache = new Map<string, { vtt: string; expiresAt: number }>();

export function getCachedTranslatedVtt(id: string): string | null {
  const entry = translatedVttCache.get(id);
  if (!entry) return null;
  if (entry.expiresAt < Date.now()) {
    translatedVttCache.delete(id);
    return null;
  }
  return entry.vtt;
}

function extractFirstSrtFromZipBuffer(zipBuf: Buffer): Uint8Array | null {
  const maxDecompressed = 6 * 1024 * 1024;
  let offset = 0;
  while (offset + 30 < zipBuf.length) {
    if (zipBuf.readUInt32LE(offset) !== 0x04034b50) break;
    const compressionMethod = zipBuf.readUInt16LE(offset + 8);
    const compressedSize = zipBuf.readUInt32LE(offset + 18);
    const fileNameLen = zipBuf.readUInt16LE(offset + 26);
    const extraLen = zipBuf.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const dataStart = nameStart + fileNameLen + extraLen;
    const fileName = zipBuf.subarray(nameStart, nameStart + fileNameLen).toString('utf8');
    if (compressedSize > 4 * 1024 * 1024 || dataStart + compressedSize > zipBuf.length) break;
    const rawData = zipBuf.subarray(dataStart, dataStart + compressedSize);
    if (/\.(srt|vtt)$/i.test(fileName)) {
      if (compressionMethod === 0) return new Uint8Array(rawData);
      if (compressionMethod === 8) return new Uint8Array(inflateRawSync(rawData, { maxOutputLength: maxDecompressed }));
    }
    offset = dataStart + compressedSize;
  }
  return null;
}

async function fetchYifyMovieSubtitles(
  imdbId: string,
  preferredLang: string
): Promise<Array<{ id: string; url: string; fileName: string; lang: string }>> {
  if (!imdbId || !imdbId.startsWith('tt')) return [];
  const targetLangWord =
    preferredLang === 'ar'
      ? 'arabic'
      : preferredLang === 'en'
      ? 'english'
      : preferredLang === 'fr'
      ? 'french'
      : preferredLang === 'es'
      ? 'spanish'
      : preferredLang === 'tr'
      ? 'turkish'
      : '';
  if (!targetLangWord) return [];

  try {
    const res = await fetch(`https://yifysubtitles.ch/movie-imdb/${encodeURIComponent(imdbId)}`, {
      signal: AbortSignal.timeout(4500),
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
      },
    });
    if (!res.ok) return [];
    const html = await res.text();
    const rowMatches = html.matchAll(
      /<tr[^>]*data-id="(\d+)"[^>]*>([\s\S]*?)<\/tr>/gi
    );
    const out: Array<{ id: string; url: string; fileName: string; lang: string }> = [];
    for (const m of rowMatches) {
      const rowHtml = m[2];
      const langHit = rowHtml.match(/<span class="sub-lang">([^<]+)<\/span>/i)?.[1]?.trim().toLowerCase();
      if (langHit !== targetLangWord) continue;
      const hrefMatch = rowHtml.match(/href="(\/subtitles\/[^"]+)"/i);
      if (!hrefMatch) continue;
      const zipPath = hrefMatch[1].replace(/^\/subtitles\//i, '/subtitle/') + '.zip';
      const release = rowHtml
        .match(/<span class="text-muted">subtitle<\/span>\s*([^<]+)/i)?.[1]
        ?.trim() || 'YIFY WEB';
      out.push({
        id: `yify_${m[1]}`,
        url: `https://yifysubtitles.ch${zipPath}`,
        fileName: release,
        lang: preferredLang,
      });
      if (out.length >= 3) break;
    }
    return out;
  } catch {
    return [];
  }
}

async function fetchAndDecodeSubtitlePayload(url: string): Promise<string> {
  if (!isSafeExternalTargetUrl(url)) return '';
  const isRezesubs = /rezesubs\.com|vidzee\.wtf/i.test(url);
  const needsChromeUa = isRezesubs || /workers\.dev|hakunaymatata\.com/i.test(url);
  const res = await fetch(url, {
    signal: AbortSignal.timeout(4500),
    headers: isRezesubs
      ? {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
          Referer: 'https://player.vidzee.wtf/',
          Origin: 'https://player.vidzee.wtf',
        }
      : needsChromeUa
      ? {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
        }
      : { 'User-Agent': 'TemporaryUserAgent' },
  });
  if (!res.ok) return '';
  const cLen = Number(res.headers.get('content-length') || 0);
  if (cLen > 4 * 1024 * 1024) return '';

  let buf: Uint8Array = new Uint8Array(await res.arrayBuffer());
  if (buf.length < 150 || buf.length > 4 * 1024 * 1024) return '';
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
    const extracted = extractFirstSrtFromZipBuffer(Buffer.from(buf));
    if (!extracted) return '';
    buf = extracted;
  } else if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    buf = new Uint8Array(gunzipSync(buf, { maxOutputLength: 6 * 1024 * 1024 }));
  }
  if (buf.length < 250) return '';

  return decodeSubtitleBuffer(buf);
}

interface VerifiedSubtitleCandidate extends SubtitleTrackOption {
  score: number;
  cueCount: number;
  decodedText: string;
  timingSig: TimingSignature | null;
}

async function verifyAndScoreSubtitleTrack(
  rawTrack: any,
  preferredLang: string,
  index: number
): Promise<VerifiedSubtitleCandidate | null> {
  const url = String(rawTrack?.url || '');
  if (!url) return null;

  const isRezesubs = /rezesubs\.com|vidzee\.wtf/i.test(url);
  try {
    const decoded = await fetchAndDecodeSubtitlePayload(url);
    if (!decoded) return null;

    const requireArabic = preferredLang === 'ar';
    const stats = analyzeSubtitleTrackStats(decoded);
    if (stats.validCount < 8) return null;
    if (requireArabic && stats.arabicCount < 6) return null;

    const langNames: Record<string, string> = {
      ar: 'العربية',
      en: 'الإنجليزية',
      fr: 'الفرنسية',
      es: 'الإسبانية',
      tr: 'التركية',
    };

    const metaLabel = [
      rawTrack?.fileName,
      rawTrack?.subtitleFileName,
      rawTrack?.movieReleaseName,
      rawTrack?.releaseFormat,
      rawTrack?.label,
    ]
      .filter((x) => typeof x === 'string' && x.trim())
      .join(' ');
    const rawLabel =
      metaLabel ||
      url.split('/').pop()?.replace(/\.(srt|vtt|gz|zip)$/gi, '') ||
      '';

    const downloads =
      typeof rawTrack?.downloads === 'number' && Number.isFinite(rawTrack.downloads)
        ? Math.max(0, Math.round(rawTrack.downloads))
        : 0;
    const sourceName =
      typeof rawTrack?.sourceName === 'string' && rawTrack.sourceName.trim()
        ? rawTrack.sourceName.trim()
        : isRezesubs
        ? 'NYXO Sync'
        : 'OpenSubtitles';
    const author =
      typeof rawTrack?.author === 'string' && rawTrack.author.trim()
        ? rawTrack.author.trim()
        : '';

    let score = Math.min(60, Math.round(stats.validCount / 5));
    if (downloads > 0) {
      score += Math.min(45, Math.round(Math.log10(downloads + 1) * 9));
    }
    if (requireArabic) {
      const arRatio = stats.arabicCount / Math.max(1, stats.validCount);
      score += Math.round(arRatio * 55);
    }
    if (isRezesubs) score += 8;
    score -= Math.min(50, stats.replacementErrors * 5);
    score -= Math.round(stats.microCueRatio * 40);

    // Prefer WEB-DL/WEBRip/Streaming encodes which match CDN streams timing best
    if (/web[-.]?dl|webrip|netflix|nf\b|amzn|hulu|crunchyroll|cr\b|dsnp|hbo|\bweb\b/i.test(rawLabel)) {
      score += 18;
    } else if (/bdrip|brrip|bluray|dvdrip|hdtv/i.test(rawLabel)) {
      score -= 8;
    }
    score -= index * 0.1;

    return {
      id: String(rawTrack.id || `sub_${index}`),
      lang: preferredLang,
      label: langNames[preferredLang] || preferredLang.toUpperCase(),
      rawUrl: url,
      vttUrl: `/api/subtitles/vtt?url=${encodeURIComponent(url)}`,
      releaseName: rawLabel
        ? rawLabel.slice(0, 42)
        : `ترجمة موثّقة #${index + 1}`,
      downloads: downloads || undefined,
      sourceName,
      author: author || undefined,
      score,
      cueCount: stats.validCount,
      decodedText: decoded,
      timingSig: stats.timingSig,
    };
  } catch {
    return null;
  }
}

function alignTrackWithReference(
  target: VerifiedSubtitleCandidate,
  referenceSig: TimingSignature,
  streamDurationSec = 0
): { syncScoreDelta: number; autoShiftSec: number } {
  const sig = target.timingSig;
  if (!sig) return { syncScoreDelta: 0, autoShiftSec: 0 };

  const countRatio =
    Math.min(sig.dialogueCount, referenceSig.dialogueCount) /
    Math.max(1, Math.max(sig.dialogueCount, referenceSig.dialogueCount));
  if (countRatio < 0.35) {
    return { syncScoreDelta: -30, autoShiftSec: 0 };
  }

  const startDelta = referenceSig.firstDialogueStart - sig.firstDialogueStart;
  const endDelta = referenceSig.lastDialogueEnd - sig.lastDialogueEnd;
  const rawDeltas = sig.quantiles.map((t, i) => referenceSig.quantiles[i] - t);
  const sortedDeltas = [...rawDeltas].sort((a, b) => a - b);
  const quantileMed = (sortedDeltas[2] + sortedDeltas[3]) / 2;
  const iqr = sortedDeltas[4] - sortedDeltas[1];

  // Penalty if subtitle ends noticeably past actual stream duration (> 25s overflow)
  const durationPenalty =
    streamDurationSec > 120 && sig.lastDialogueEnd > streamDurationSec + 25 ? -35 : 0;

  const anchorSpread = Math.abs(startDelta - endDelta);
  const absStart = Math.abs(startDelta);
  const absMed = Math.abs(quantileMed);

  // Case 1: Naturally aligned at dialogue onset (<= 0.85s) AND doesn't exhibit huge drift across episode
  if (absStart <= 0.85 && (absMed <= 3.5 || countRatio >= 0.45)) {
    const tightnessBonus = Math.round(145 - absStart * 45);
    return { syncScoreDelta: tightnessBonus + durationPenalty, autoShiftSec: 0 };
  }

  // Case 2: Unequal cue counts -> trust startDelta if end doesn't wildly contradict
  if (iqr > 3.2) {
    if (absStart >= 0.85 && absStart <= 45 && (anchorSpread <= 8 || Math.abs(endDelta) <= 25)) {
      return {
        syncScoreDelta: 30 + durationPenalty,
        autoShiftSec: Number(startDelta.toFixed(2)),
      };
    }
    return { syncScoreDelta: -40 + durationPenalty, autoShiftSec: 0 };
  }

  // Case 3: Matching cue structure (iqr <= 3.2) -> quantile median is reliable
  if (absMed <= 0.55) {
    const tightnessBonus = Math.round(140 - absMed * 35);
    return { syncScoreDelta: tightnessBonus + durationPenalty, autoShiftSec: 0 };
  }

  const q05Agrees = Math.abs(rawDeltas[0] - quantileMed) <= 2.2;
  if (absMed <= 45 && iqr <= 2.5) {
    const baseBonus = absMed <= 1.5 ? 75 : 35;
    const safeToAutoShift =
      absMed >= 0.55 && iqr <= 1.6 && countRatio >= 0.5 && q05Agrees;
    return {
      syncScoreDelta: baseBonus + durationPenalty,
      autoShiftSec: safeToAutoShift ? Number(quantileMed.toFixed(2)) : 0,
    };
  }

  return { syncScoreDelta: -35 + durationPenalty, autoShiftSec: 0 };
}

function parseRawSubtitleBlocks(rawText: string): Array<{ timing: string; text: string }> {
  const norm = rawText
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/(\d{1,2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
  const out: Array<{ timing: string; text: string }> = [];
  for (const block of norm.split(/\n{2,}/)) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    const tIdx = lines.findIndex((l) => l.includes('-->'));
    if (tIdx === -1) continue;
    const rawBody = lines.slice(tIdx + 1).join('\n');
    if (isSubtitlePromoOrAdBlock(rawBody)) continue;
    const text = cleanSubtitleCueText(rawBody);
    if (!text) continue;
    out.push({ timing: lines[tIdx], text });
  }
  return out;
}

const naturalVttInFlight = new Map<
  string,
  Promise<{ ok: true; vtt: string } | { ok: false; status: number; error: string }>
>();

function parseIndexedSubtitleJsonResponse(
  rawText: string,
  expectedLength: number
): Map<number, string> {
  const result = new Map<number, string>();
  const stripped = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();

  try {
    const parsed = JSON.parse(stripped);
    if (Array.isArray(parsed)) {
      for (let pos = 0; pos < parsed.length; pos++) {
        const entry = parsed[pos];
        if (entry && typeof entry === 'object' && 't' in entry) {
          const idx =
            typeof (entry as any).i === 'number' && Number.isInteger((entry as any).i)
              ? (entry as any).i
              : pos;
          const val = typeof (entry as any).t === 'string' ? cleanSubtitleCueText((entry as any).t) : '';
          if (idx >= 0 && idx < expectedLength && val) {
            result.set(idx, val);
          }
        } else if (typeof entry === 'string') {
          const val = cleanSubtitleCueText(entry);
          if (pos < expectedLength && val) {
            result.set(pos, val);
          }
        }
      }
      if (result.size > 0) return result;
    }
  } catch {
    // Fall through to object-level recovery on truncated JSON
  }

  // Recover complete {"i":N,"t":"..."} pairs if response was truncated at the tail
  const pairRe = /\{\s*"i"\s*:\s*(\d+)\s*,\s*"t"\s*:\s*"((?:[^"\\]|\\.)*)"\s*\}/g;
  for (const m of stripped.matchAll(pairRe)) {
    const idx = parseInt(m[1], 10);
    if (!Number.isFinite(idx) || idx < 0 || idx >= expectedLength) continue;
    try {
      const decoded = JSON.parse(`"${m[2]}"`);
      if (typeof decoded === 'string') {
        const clean = cleanSubtitleCueText(decoded);
        if (clean) result.set(idx, clean);
      }
    } catch {
      // ignore malformed single item
    }
  }
  return result;
}

function isUntranslatedEnglishLine(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (hasArabicScript(trimmed)) return false;
  // Require at least one alphabetic Latin word (>= 2 letters) to consider it untranslated dialogue
  return /[A-Za-z]{2,}/.test(trimmed);
}

async function translateCueListContextual(params: {
  ai: GoogleGenAI;
  cues: Array<{ timing: string; text: string }>;
  mode: 'en_to_ar' | 'polish_ar';
  title?: string;
  mediaType?: MediaType;
}): Promise<{
  ok: true;
  lines: string[];
} | {
  ok: false;
  rateLimited: boolean;
  reason: string;
}> {
  const { ai, cues, mode, title = '', mediaType = 'series' } = params;
  const workLabel = title ? ` (${title})` : '';
  const systemInstruction =
    mode === 'en_to_ar'
      ? `أنت مترجم أفلام ومسلسلات وأنمي محترف${workLabel} (${mediaType}). مهمتك ترجمة أسطر الحوار من الإنجليزية إلى عربية فصيحة عصرية طبيعية وسلسة ومناسبة للعرض السينمائي. يُمنع منعاً باتاً الترجمة الحرفية كلمة بكلمة، ويُمنع ترك أي جملة إنجليزية بدون ترجمة عربية؛ انقل المعنى المقصود والتعبيرات الاصطلاحية (Idioms) والنبرة الدرامية أو الكوميدية بما يبدو كحوار عربي طبيعي مكتوب بإتقان مع الإيجاز. حافظ على فواصل الأسطر فقط عند الحاجة ولا تُرجع أي وسوم مثل \\N أو HTML.`
      : `أنت مدقق ومترجم حوارات سينمائية محترف${workLabel} (${mediaType}). الأسطر العربية التالية تحتوي أحياناً على ترجمة حرفية أو ركيكة أو كلمات دخيلة. أعد صياغتها لتصبح عربية طبيعية سلسة ومقنعة درامياً بدون ترجمة حرفية مع الحفاظ على المعنى وسياق المشهد وإيجاز الترجمة على الشاشة، ولا تترك أي جمل إنجليزية أو وسوم.`;

  const runIndexedBatch = async (
    items: Array<{ idx: number; text: string }>,
    strictEnglishFix = false
  ): Promise<{ mapped: Map<number, string>; rateLimited: boolean }> => {
    const localToGlobal = new Map<number, number>();
    const payloadLines = items.map((it, localIdx) => {
      localToGlobal.set(localIdx, it.idx);
      return `${localIdx}: ${it.text.replace(/\n+/g, ' | ')}`;
    });

    const prompt =
      mode === 'en_to_ar'
        ? `${strictEnglishFix ? 'CRITICAL: Translate EVERY single line into Arabic (do NOT leave English words untranslated). ' : ''}Translate these ${items.length} subtitle lines into natural, non-literal Arabic dialogue. Return ONLY a JSON array of objects [{"i": number, "t": string}] matching every index 0..${items.length - 1}:\n${payloadLines.join('\n')}`
        : `Rewrite these ${items.length} Arabic subtitle lines into natural, non-literal cinematic Arabic dialogue. Return ONLY a JSON array of objects [{"i": number, "t": string}] matching every index 0..${items.length - 1}:\n${payloadLines.join('\n')}`;

    const gRes = await callGeminiWithResilience(
      ai,
      (model, thinking) =>
        ai.models.generateContent({
          model,
          contents: prompt,
          config: {
            systemInstruction,
            thinkingConfig: { thinkingLevel: thinking },
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  i: { type: Type.INTEGER },
                  t: { type: Type.STRING },
                },
                required: ['i', 't'],
              },
            },
          },
        }),
      { preferLite: true }
    );

    if (!gRes.ok) {
      return { mapped: new Map(), rateLimited: gRes.rateLimited };
    }

    const localMap = parseIndexedSubtitleJsonResponse(gRes.data.text ?? '[]', items.length);
    const globalMap = new Map<number, string>();
    for (const [localIdx, translated] of localMap.entries()) {
      const globalIdx = localToGlobal.get(localIdx);
      if (globalIdx !== undefined && translated) {
        globalMap.set(globalIdx, translated);
      }
    }
    return { mapped: globalMap, rateLimited: false };
  };

  const outLines = new Array<string>(cues.length).fill('');
  let quotaExhausted = false;
  let succeededBatches = 0;

  const batchSize = 200;
  const batches: Array<Array<{ idx: number; text: string }>> = [];
  for (let i = 0; i < cues.length; i += batchSize) {
    batches.push(
      cues.slice(i, i + batchSize).map((c, offset) => ({ idx: i + offset, text: c.text }))
    );
  }

  const concurrency = 4;
  for (let i = 0; i < batches.length && !quotaExhausted; i += concurrency) {
    const slice = batches.slice(i, i + concurrency);
    await Promise.all(
      slice.map(async (batch) => {
        if (quotaExhausted) return;
        const res = await runIndexedBatch(batch);
        if (res.rateLimited) {
          quotaExhausted = true;
        }
        if (res.mapped.size > 0) {
          succeededBatches++;
          for (const [idx, val] of res.mapped.entries()) {
            outLines[idx] = val;
          }
        }
      })
    );
  }

  // Single targeted repair pass for any missing cues OR lines accidentally left in English
  if (!quotaExhausted) {
    const missingItems: Array<{ idx: number; text: string }> = [];
    for (let idx = 0; idx < cues.length; idx++) {
      const val = outLines[idx];
      if (!val || (mode === 'en_to_ar' && isUntranslatedEnglishLine(val))) {
        missingItems.push({ idx, text: cues[idx].text });
      }
    }
    if (missingItems.length > 0) {
      const repairSlices: Array<Array<{ idx: number; text: string }>> = [];
      for (let i = 0; i < missingItems.length; i += 100) {
        repairSlices.push(missingItems.slice(i, i + 100));
      }
      for (let i = 0; i < repairSlices.length && !quotaExhausted; i += 3) {
        await Promise.all(
          repairSlices.slice(i, i + 3).map(async (subBatch) => {
            if (quotaExhausted) return;
            const res = await runIndexedBatch(subBatch, true);
            if (res.rateLimited) quotaExhausted = true;
            if (res.mapped.size > 0) {
              succeededBatches++;
              for (const [idx, val] of res.mapped.entries()) {
                outLines[idx] = val;
              }
            }
          })
        );
      }
    }
  }

  if (succeededBatches === 0) {
    return {
      ok: false,
      rateLimited: quotaExhausted,
      reason: quotaExhausted ? 'quota_exhausted' : 'generation_failed',
    };
  }

  if (mode === 'en_to_ar') {
    let arabicCount = 0;
    for (let i = 0; i < cues.length; i++) {
      if (hasArabicScript(outLines[i])) arabicCount++;
    }
    const minRequiredRatio = cues.length >= 20 ? 0.72 : 0.5;
    if (arabicCount / Math.max(1, cues.length) < minRequiredRatio) {
      return {
        ok: false,
        rateLimited: quotaExhausted,
        reason: quotaExhausted ? 'quota_exhausted' : 'incomplete_translation',
      };
    }
  }

  // Final cleanup: fill any small isolated gaps safely & sanitize every cue
  const finalLines = cues.map((c, idx) => {
    const candidate = cleanSubtitleCueText(outLines[idx] || '');
    if (candidate) {
      if (mode === 'en_to_ar' && isUntranslatedEnglishLine(candidate)) {
        // Do not leak long raw English dialogue sentences into an Arabic track
        return '';
      }
      return candidate;
    }
    if (mode === 'polish_ar') {
      return cleanSubtitleCueText(c.text);
    }
    return '';
  });

  return { ok: true, lines: finalLines };
}

async function translateEnglishSubToArabicTrack(
  sourceTrack: SubtitleTrackOption & { decodedText: string }
): Promise<SubtitleTrackOption | null> {
  const ai = getGeminiClient();
  if (!ai) return null;

  const cacheId = createHash('sha1').update(sourceTrack.rawUrl).digest('hex').slice(0, 16);
  const existing = getCachedTranslatedVtt(cacheId);
  if (existing) {
    return {
      id: `ar_ai_${cacheId}`,
      lang: 'ar',
      label: 'العربية (ترجمة تلقائية)',
      rawUrl: sourceTrack.rawUrl,
      vttUrl: `/api/subtitles/translated?id=${encodeURIComponent(cacheId)}`,
      releaseName: `ترجمة تلقائية متزامنة (${sourceTrack.releaseName.slice(0, 22)})`,
    };
  }

  const cues = parseRawSubtitleBlocks(sourceTrack.decodedText).slice(0, 1400);
  if (cues.length < 8) return null;

  const translated = await translateCueListContextual({
    ai,
    cues,
    mode: 'en_to_ar',
    mediaType: 'series',
  });
  if (!translated.ok) return null;

  const vttBlocks = cues
    .map((c, idx) => {
      const line = translated.lines[idx];
      return line ? `${c.timing}\n${line}` : '';
    })
    .filter(Boolean);
  if (vttBlocks.length < 6) return null;

  const vttBody = `WEBVTT\n\n${vttBlocks.join('\n\n')}`;
  translatedVttCache.set(cacheId, { vtt: vttBody, expiresAt: Date.now() + 2 * 60 * 60_000 });

  return {
    id: `ar_ai_${cacheId}`,
    lang: 'ar',
    label: 'العربية (ترجمة تلقائية)',
    rawUrl: sourceTrack.rawUrl,
    vttUrl: `/api/subtitles/translated?id=${encodeURIComponent(cacheId)}`,
    releaseName: `ترجمة تلقائية متزامنة (${vttBlocks.length} سطر)`,
    sourceName: 'NYXO AutoTranslate',
    cueCount: vttBlocks.length,
  };
}

function buildNaturalArabicTrackOption(params: {
  sourceRawUrl: string;
  mode: 'en_to_ar' | 'polish_ar';
  title?: string;
  mediaType: MediaType;
  cueCount?: number;
  shiftSec?: number;
}): SubtitleTrackOption {
  const { sourceRawUrl, mode, title = '', mediaType, cueCount, shiftSec = 0 } = params;
  const qs = new URLSearchParams({
    url: sourceRawUrl,
    mode,
    title: title.slice(0, 120),
    mediaType,
  });
  if (Math.abs(shiftSec) >= 0.35) {
    qs.set('shift', String(Number(shiftSec.toFixed(2))));
  }
  const cacheId = createHash('sha1')
    .update(`${sourceRawUrl}::${mode}::${title}::${Number(shiftSec.toFixed(2))}`)
    .digest('hex')
    .slice(0, 18);
  const isCached = Boolean(
    naturalVttCache.get(cacheId) && naturalVttCache.get(cacheId)!.expiresAt > Date.now()
  );

  return {
    id: `ar_natural_${cacheId}`,
    lang: 'ar',
    label: 'العربية (صياغة طبيعية)',
    rawUrl: sourceRawUrl,
    vttUrl: `/api/subtitles/natural?${qs.toString()}`,
    releaseName: 'ترجمة عربية طبيعية بالسياق (غير حرفية)',
    sourceName: 'ملف بديل محسّن',
    author: mode === 'en_to_ar' ? 'صياغة احترافية من النص الأصلي' : 'إعادة صياغة طبيعية للحوار',
    cueCount,
    isNaturalAlt: true,
    syncStatus: isCached ? 'جاهزة ومتزامنة' : 'صياغة ذكية عند الاختيار',
  };
}

function shiftVttTimestamp(sec: number): string {
  const clamped = Math.max(0, sec);
  const totalMs = Math.round(clamped * 1000);
  const hrs = Math.floor(totalMs / 3600000);
  const mins = Math.floor((totalMs % 3600000) / 60000);
  const secs = Math.floor((totalMs % 60000) / 1000);
  const ms = totalMs % 1000;
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

function applyShiftToCueTiming(timingLine: string, shiftSec: number): string {
  if (Math.abs(shiftSec) < 0.05) return timingLine;
  const [startRaw, endRest] = timingLine.split('-->');
  if (!startRaw || !endRest) return timingLine;
  const endParts = endRest.trim().split(/\s+/);
  const endRaw = endParts[0];
  const extraSettings = endParts.slice(1).join(' ');
  const nextStart = Math.max(0, parseSubSec(startRaw) + shiftSec);
  const nextEnd = Math.max(nextStart + 0.1, parseSubSec(endRaw) + shiftSec);
  return `${shiftVttTimestamp(nextStart)} --> ${shiftVttTimestamp(nextEnd)}${
    extraSettings ? ` ${extraSettings}` : ''
  }`;
}

export async function generateNaturalArabicVtt(params: {
  rawUrl: string;
  mode: 'en_to_ar' | 'polish_ar';
  title?: string;
  mediaType?: MediaType;
  shiftSec?: number;
}): Promise<{ ok: true; vtt: string } | { ok: false; status: number; error: string }> {
  const { rawUrl, mode, title = '', mediaType = 'series', shiftSec = 0 } = params;
  const cleanShift = Number.isFinite(shiftSec) ? Math.max(-120, Math.min(120, shiftSec)) : 0;
  const cacheId = createHash('sha1')
    .update(`${rawUrl}::${mode}::${title}::${Number(cleanShift.toFixed(2))}`)
    .digest('hex')
    .slice(0, 18);

  const cached = naturalVttCache.get(cacheId);
  if (cached && cached.expiresAt > Date.now()) {
    return { ok: true, vtt: cached.vtt };
  }

  const inFlight = naturalVttInFlight.get(cacheId);
  if (inFlight) {
    return inFlight;
  }

  const workPromise = (async (): Promise<
    { ok: true; vtt: string } | { ok: false; status: number; error: string }
  > => {
    const ai = getGeminiClient();
    if (!ai) {
      return {
        ok: false,
        status: 503,
        error:
          'تجهيز الترجمة الطبيعية البديلة يتطلب توفر مفتاح GEMINI_API_KEY في إعدادات الخادم. تم الإبقاء على الترجمة الحالية.',
      };
    }

    let decoded = '';
    try {
      decoded = await fetchAndDecodeSubtitlePayload(rawUrl);
    } catch {
      decoded = '';
    }
    if (!decoded) {
      return {
        ok: false,
        status: 502,
        error: 'تعذر تحميل ملف المصدر لتجهيز الترجمة الطبيعية حالياً. تم الإبقاء على الترجمة الحالية.',
      };
    }

    const cues = parseRawSubtitleBlocks(decoded).slice(0, 1500);
    if (cues.length < 4) {
      return {
        ok: false,
        status: 502,
        error: 'ملف المصدر لا يحتوي على أسطر حوار كافية للصياغة البديلة.',
      };
    }

    const translated = await translateCueListContextual({
      ai,
      cues,
      mode,
      title,
      mediaType,
    });

    if (!translated.ok) {
      const errOut = translated as { ok: false; rateLimited: boolean; reason: string };
      if (errOut.rateLimited) {
        return {
          ok: false,
          status: 429,
          error:
            'تم الوصول للحد اليومي المجاني لميزة الصياغة الذكية (Gemini API). يمكنك اختيار أي ملف ترجمة آخر من القائمة بالأسفل.',
        };
      }
      return {
        ok: false,
        status: 502,
        error: 'تعذر إتمام الصياغة الطبيعية حالياً. يمكنك اختيار ترجمة بديلة أخرى من القائمة.',
      };
    }

    const vttBlocks = cues
      .map((c, idx) => {
        const textLine = translated.lines[idx];
        if (!textLine) return '';
        return `${applyShiftToCueTiming(c.timing, cleanShift)}\n${textLine}`;
      })
      .filter(Boolean);

    if (vttBlocks.length < 4) {
      return {
        ok: false,
        status: 502,
        error: 'تعذر استخلاص أسطر عربية مكتملة من الملف البديل حالياً.',
      };
    }

    const vttBody = `WEBVTT\n\n${vttBlocks.join('\n\n')}`;
    if (naturalVttCache.size > 80) {
      const oldest = naturalVttCache.keys().next().value;
      if (oldest) naturalVttCache.delete(oldest);
    }
    naturalVttCache.set(cacheId, { vtt: vttBody, expiresAt: Date.now() + 2 * 60 * 60_000 });
    return { ok: true, vtt: vttBody };
  })();

  naturalVttInFlight.set(cacheId, workPromise);
  try {
    return await workPromise;
  } finally {
    naturalVttInFlight.delete(cacheId);
  }
}

async function fetchVidZeeSubtitlesRaw(params: {
  tmdbId: string;
  mediaType: MediaType;
  seasonNumber: number;
  episodeNumber: number;
}): Promise<any[]> {
  const { tmdbId, mediaType, seasonNumber, episodeNumber } = params;
  if (!tmdbId) return [];

  const endpoint =
    mediaType === 'movie'
      ? `https://core.vidzee.wtf/subs/movie/${encodeURIComponent(tmdbId)}`
      : `https://core.vidzee.wtf/subs/tv/${encodeURIComponent(tmdbId)}/${seasonNumber}/${episodeNumber}`;

  const data = await fetchJsonSafe(endpoint, 5000);
  return Array.isArray(data) ? data : [];
}

function mapVidZeeSubsByLang(rawList: any[], targetLang: string): any[] {
  return rawList
    .filter((item) => item?.file && matchesPreferredSubtitleLang(String(item.label || ''), targetLang))
    .slice(0, 5)
    .map((item, idx) => ({
      id: `vidzee_${targetLang}_${idx}`,
      url: String(item.file),
      fileName: `WEB Sync ${String(item.label || '')}`.trim(),
      sourceName: 'NYXO WEB Sync',
      lang: targetLang,
    }));
}

async function fetchSubVdrkSubtitles(params: {
  tmdbId: string;
  mediaType: MediaType;
  seasonNumber: number;
  episodeNumber: number;
  preferredLang: string;
}): Promise<any[]> {
  const { tmdbId, mediaType, seasonNumber, episodeNumber, preferredLang } = params;
  if (!tmdbId || !/^\d+$/.test(tmdbId)) return [];
  const url =
    mediaType === 'movie'
      ? `https://sub.vdrk.site/v2/movie/${encodeURIComponent(tmdbId)}`
      : `https://sub.vdrk.site/v2/tv/${encodeURIComponent(tmdbId)}/${seasonNumber}/${episodeNumber}`;

  try {
    const data = await fetchJsonSafe(url, 4500);
    if (!Array.isArray(data)) return [];
    return data
      .filter((item) => {
        const label = String(item?.label || item?.lang || '');
        const file = String(item?.file || item?.url || '');
        return file.startsWith('http') && matchesPreferredSubtitleLang(label, preferredLang);
      })
      .slice(0, 4)
      .map((item, idx) => ({
        id: `vdrk_${preferredLang}_${idx}`,
        url: String(item.file || item.url),
        fileName: String(item.label || 'VDRK WebVTT').trim(),
        sourceName: 'VDRK',
        lang: preferredLang,
      }));
  } catch {
    return [];
  }
}

async function fetchRestOpenSubtitlesFallback(params: {
  imdbId: string;
  mediaType: MediaType;
  seasonNumber: number;
  episodeNumber: number;
  preferredLang: string;
}): Promise<any[]> {
  if (!params.imdbId || !params.imdbId.startsWith('tt')) return [];
  const numImdb = params.imdbId.replace(/^tt/, '');
  const langMap: Record<string, string> = {
    ar: 'ara',
    en: 'eng',
    fr: 'fre',
    es: 'spa',
    tr: 'tur',
  };
  const lang3 = langMap[params.preferredLang] || 'ara';
  const restUrl =
    params.mediaType === 'movie'
      ? `https://rest.opensubtitles.org/search/imdbid-${numImdb}/sublanguageid-${lang3}`
      : `https://rest.opensubtitles.org/search/episode-${params.episodeNumber}/imdbid-${numImdb}/season-${params.seasonNumber}/sublanguageid-${lang3}`;

  try {
    const res = await fetch(restUrl, {
      signal: AbortSignal.timeout(4800),
      headers: {
        Accept: 'application/json',
        'User-Agent': 'TemporaryUserAgent',
      },
    });
    if (!res.ok) return [];
    const list = await res.json();
    if (!Array.isArray(list)) return [];
    return list
      .filter(
        (item) =>
          item?.SubDownloadLink &&
          (!item?.SubFormat || /^(srt|vtt)$/i.test(String(item.SubFormat).trim()))
      )
      .sort((a, b) => (Number(b.SubDownloadsCnt) || 0) - (Number(a.SubDownloadsCnt) || 0))
      .slice(0, 10)
      .map((item) => ({
        id: `rest_os_${String(item.IDSubtitleFile || item.IDSubtitle || '')}`,
        url: String(item.SubDownloadLink),
        fileName: String(item.MovieReleaseName || item.SubFileName || ''),
        downloads: Number(item.SubDownloadsCnt) || 0,
        author: String(item.UserNickName || '').trim(),
        sourceName: 'OpenSubtitles',
        lang: lang3,
      }));
  } catch {
    return [];
  }
}

function buildSubtitleContentFingerprint(decodedText: string, cueCount: number): string {
  const blocks = parseRawSubtitleBlocks(decodedText);
  const sample = blocks
    .slice(0, 6)
    .map((b) => b.text.replace(/[^\p{L}\p{N}]/gu, ''))
    .filter((t) => t.length >= 6)
    .slice(0, 2)
    .join('|');
  return `${Math.round(cueCount / 5) * 5}::${sample}`;
}

async function gatherAndRankSubtitles(params: {
  imdbId: string;
  tmdbId?: string;
  title?: string;
  mediaType: MediaType;
  seasonNumber?: number;
  episodeNumber?: number;
  preferredLang?: string;
  streamDurationSec?: number;
}): Promise<{
  ranked: Array<VerifiedSubtitleCandidate & { appliedShiftSec?: number }>;
  enRefs: VerifiedSubtitleCandidate[];
}> {
  let imdbId = params.imdbId.trim();
  let tmdbId = (params.tmdbId || '').trim();
  const { mediaType, seasonNumber = 1, episodeNumber = 1, streamDurationSec = 0 } = params;
  const preferred = (params.preferredLang || 'ar').toLowerCase();

  if (!imdbId && params.title) {
    const hit = await lookupImdbSuggestion(params.title, mediaType);
    if (hit?.imdbId) imdbId = hit.imdbId;
  }

  if (!tmdbId && imdbId) {
    const resolved = await resolveTmdbId({ imdbId, mediaType });
    tmdbId = resolved.tmdbId;
  }

  if (!imdbId && !tmdbId) return { ranked: [], enRefs: [] };

  const kind = mediaType === 'movie' ? 'movie' : 'series';
  const videoId =
    kind === 'movie' ? imdbId : `${imdbId}:${seasonNumber}:${episodeNumber}`;

  const [vidzeeRawSubs, stremioData, restOsTracks, vdrkTracks, yifyTracks, vidnestSubTracks] = await Promise.all([
    tmdbId
      ? fetchVidZeeSubtitlesRaw({
          tmdbId,
          mediaType,
          seasonNumber,
          episodeNumber,
        })
      : Promise.resolve([]),
    imdbId && imdbId.startsWith('tt')
      ? fetchJsonSafe(
          `https://opensubtitles-v3.strem.io/subtitles/${kind}/${videoId}.json`,
          4500
        )
      : Promise.resolve(null),
    imdbId && imdbId.startsWith('tt')
      ? fetchRestOpenSubtitlesFallback({
          imdbId,
          mediaType,
          seasonNumber,
          episodeNumber,
          preferredLang: preferred,
        })
      : Promise.resolve([]),
    tmdbId
      ? fetchSubVdrkSubtitles({
          tmdbId,
          mediaType,
          seasonNumber,
          episodeNumber,
          preferredLang: preferred,
        })
      : Promise.resolve([]),
    mediaType === 'movie' && imdbId.startsWith('tt')
      ? fetchYifyMovieSubtitles(imdbId, preferred).then((arr) =>
          arr.map((item) => ({ ...item, sourceName: 'YIFY' }))
        )
      : Promise.resolve([]),
    tmdbId
      ? getVidNestSubtitlesFallback({
          tmdbId,
          mediaType,
          seasonNumber,
          episodeNumber,
          preferredLang: preferred,
        })
      : Promise.resolve([]),
  ]);

  const vidzeeTracks = mapVidZeeSubsByLang(vidzeeRawSubs, preferred);
  const subs: any[] = stremioData?.subtitles ?? [];
  const stremioMatching = subs
    .filter((s) => s?.url && matchesPreferredSubtitleLang(String(s.lang || ''), preferred))
    .slice(0, 6)
    .map((s) => ({ ...s, sourceName: 'OpenSubtitles V3' }));

  // Prioritize rich metadata tracks (restOs has download counts & translator handles!) before generic mirrors
  const combined = [
    ...restOsTracks,
    ...vdrkTracks,
    ...yifyTracks,
    ...vidzeeTracks,
    ...stremioMatching,
    ...vidnestSubTracks,
  ];
  const seenUrls = new Set<string>();
  const uniqueTracks = combined.filter((t) => {
    const u = String(t?.url || '').trim();
    if (!u || seenUrls.has(u)) return false;
    seenUrls.add(u);
    return true;
  });

  const enRefRawCandidates =
    preferred !== 'en'
      ? [
          ...mapVidZeeSubsByLang(vidzeeRawSubs, 'en').slice(0, 3),
          ...subs
            .filter((s) => s?.url && matchesPreferredSubtitleLang(String(s.lang || ''), 'en'))
            .slice(0, 3),
        ].slice(0, 4)
      : [];

  if (uniqueTracks.length === 0) {
    return { ranked: [], enRefs: [] };
  }

  const [verifiedTargetRaw, verifiedEnRefsRaw] = await Promise.all([
    Promise.all(
      uniqueTracks.slice(0, 14).map((track, idx) => verifyAndScoreSubtitleTrack(track, preferred, idx))
    ),
    enRefRawCandidates.length > 0
      ? Promise.all(
          enRefRawCandidates.map((track, idx) => verifyAndScoreSubtitleTrack(track, 'en', idx))
        )
      : Promise.resolve([]),
  ]);

  const enRefs = verifiedEnRefsRaw
    .filter((x): x is NonNullable<typeof x> => Boolean(x && x.timingSig))
    .sort((a, b) => b.score - a.score);

  const bestEnRef = enRefs[0];

  const alignedList = verifiedTargetRaw
    .filter((x): x is NonNullable<typeof x> => Boolean(x))
    .map((track) => {
      if (!bestEnRef?.timingSig) {
        return {
          ...track,
          syncStatus: 'موثّقة',
        };
      }
      const { syncScoreDelta, autoShiftSec } = alignTrackWithReference(
        track,
        bestEnRef.timingSig,
        streamDurationSec
      );
      const adjustedScore = track.score + syncScoreDelta;
      const nextVttUrl =
        Math.abs(autoShiftSec) >= 0.5
          ? `/api/subtitles/vtt?url=${encodeURIComponent(track.rawUrl)}&shift=${autoShiftSec}`
          : track.vttUrl;
      const syncStatus =
        Math.abs(autoShiftSec) >= 0.5
          ? 'مضبوطة تلقائياً'
          : syncScoreDelta >= 60
          ? 'متطابقة زمنياً'
          : 'موثّقة';
      return {
        ...track,
        score: adjustedScore,
        appliedShiftSec: autoShiftSec,
        vttUrl: nextVttUrl,
        syncStatus,
      };
    })
    .sort((a, b) => {
      // Keep popular & well-synced translations at the top
      const scoreDiff = b.score - a.score;
      if (Math.abs(scoreDiff) >= 8) return scoreDiff;
      return (b.downloads || 0) - (a.downloads || 0);
    });

  // Deduplicate identical subtitle files coming from multiple mirrors, keeping highest download metadata
  const dedupedRanked: Array<VerifiedSubtitleCandidate & { appliedShiftSec?: number }> = [];
  const seenFingerprints = new Set<string>();
  for (const cand of alignedList) {
    const fp = buildSubtitleContentFingerprint(cand.decodedText, cand.cueCount);
    if (seenFingerprints.has(fp)) {
      // Preserve downloads if duplicate had none
      const existing = dedupedRanked.find(
        (d) => buildSubtitleContentFingerprint(d.decodedText, d.cueCount) === fp
      );
      if (existing && !existing.downloads && cand.downloads) {
        existing.downloads = cand.downloads;
        if (!existing.author && cand.author) existing.author = cand.author;
        if (cand.releaseName && existing.releaseName.startsWith('WEB Sync')) {
          existing.releaseName = cand.releaseName;
        }
      }
      continue;
    }
    seenFingerprints.add(fp);
    dedupedRanked.push(cand);
  }

  const ranked = dedupedRanked.map((cand, idx) => ({
    ...cand,
    isPopular: idx < 3 || (cand.downloads || 0) >= 500,
  }));

  return { ranked, enRefs };
}

const subtitlesResponseCache = new Map<string, { value: SubtitleTrackOption[]; expiresAt: number }>();
const subtitlesInFlight = new Map<string, Promise<SubtitleTrackOption[]>>();

export async function findSubtitlesForMedia(params: {
  imdbId: string;
  tmdbId?: string;
  title?: string;
  mediaType: MediaType;
  seasonNumber?: number;
  episodeNumber?: number;
  preferredLang?: string;
}): Promise<SubtitleTrackOption[]> {
  const cacheKey = `${params.imdbId.trim()}::${(params.tmdbId || '').trim()}::${(params.title || '').trim().toLowerCase()}::${params.mediaType}::${params.seasonNumber || 1}::${params.episodeNumber || 1}::${(params.preferredLang || 'ar').toLowerCase()}`;
  const cached = subtitlesResponseCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }
  const existingFlight = subtitlesInFlight.get(cacheKey);
  if (existingFlight) {
    return existingFlight;
  }
  const workPromise = _findSubtitlesForMediaImpl(params).then((res) => {
    const ttl = res.length > 0 ? 10 * 60_000 : 60_000;
    setBoundedMap(subtitlesResponseCache, cacheKey, { value: res, expiresAt: Date.now() + ttl }, 300);
    return res;
  });
  subtitlesInFlight.set(cacheKey, workPromise);
  try {
    return await workPromise;
  } finally {
    subtitlesInFlight.delete(cacheKey);
  }
}

async function _findSubtitlesForMediaImpl(params: {
  imdbId: string;
  tmdbId?: string;
  title?: string;
  mediaType: MediaType;
  seasonNumber?: number;
  episodeNumber?: number;
  preferredLang?: string;
}): Promise<SubtitleTrackOption[]> {
  let imdbId = params.imdbId.trim();
  const preferred = (params.preferredLang || 'ar').toLowerCase();
  const { mediaType, seasonNumber = 1, episodeNumber = 1 } = params;

  const { ranked, enRefs } = await gatherAndRankSubtitles(params);
  if (ranked.length > 0) {
    const baseList: SubtitleTrackOption[] = ranked
      .slice(0, 10)
      .map(({ score: _s, decodedText: _d, timingSig: _t, appliedShiftSec: _sh, ...rest }) => rest);

    if (preferred === 'ar') {
      const enSource = enRefs.find((e) => e.rawUrl && e.cueCount >= 15);
      const naturalOption = enSource
        ? buildNaturalArabicTrackOption({
            sourceRawUrl: enSource.rawUrl,
            mode: 'en_to_ar',
            title: params.title,
            mediaType,
            cueCount: enSource.cueCount,
          })
        : buildNaturalArabicTrackOption({
            sourceRawUrl: ranked[0].rawUrl,
            mode: 'polish_ar',
            title: params.title,
            mediaType,
            cueCount: ranked[0].cueCount,
            shiftSec: ranked[0].appliedShiftSec || 0,
          });
      // Preserve index 0 as the exact default subtitle while placing the natural non-literal option right at #2
      return [baseList[0], naturalOption, ...baseList.slice(1)].slice(0, 11);
    }
    return baseList;
  }

  // Fallback when user wants Arabic subtitles & direct Arabic track doesn't exist: find best English track and translate to Arabic
  if (preferred === 'ar') {
    if (!imdbId && params.title) {
      const hit = await lookupImdbSuggestion(params.title, mediaType);
      if (hit?.imdbId) imdbId = hit.imdbId;
    }
    let tmdbId = (params.tmdbId || '').trim();
    if (!tmdbId && imdbId) {
      const resolved = await resolveTmdbId({ imdbId, mediaType });
      tmdbId = resolved.tmdbId;
    }
    const kind = mediaType === 'movie' ? 'movie' : 'series';
    const videoId = kind === 'movie' ? imdbId : `${imdbId}:${seasonNumber}:${episodeNumber}`;
    const [vidzeeRawSubs, stremioData, yifyEn] = await Promise.all([
      tmdbId ? fetchVidZeeSubtitlesRaw({ tmdbId, mediaType, seasonNumber, episodeNumber }) : Promise.resolve([]),
      imdbId.startsWith('tt')
        ? fetchJsonSafe(`https://opensubtitles-v3.strem.io/subtitles/${kind}/${videoId}.json`, 4500)
        : Promise.resolve(null),
      mediaType === 'movie' && imdbId.startsWith('tt')
        ? fetchYifyMovieSubtitles(imdbId, 'en')
        : Promise.resolve([]),
    ]);
    const subs: any[] = stremioData?.subtitles ?? [];
    const enVidzee = mapVidZeeSubsByLang(vidzeeRawSubs, 'en');
    const enOs = subs
      .filter((s) => s?.url && matchesPreferredSubtitleLang(String(s.lang || ''), 'en'))
      .slice(0, 4);
    const enRest =
      enOs.length === 0 && imdbId.startsWith('tt')
        ? await fetchRestOpenSubtitlesFallback({
            imdbId,
            mediaType,
            seasonNumber,
            episodeNumber,
            preferredLang: 'en',
          })
        : [];
    const enCombined = [...enVidzee, ...enOs, ...yifyEn, ...enRest];
    if (enCombined.length > 0) {
      const verifiedEn = await Promise.all(
        enCombined.slice(0, 5).map((track, idx) => verifyAndScoreSubtitleTrack(track, 'en', idx))
      );
      const bestEn = verifiedEn
        .filter((x): x is NonNullable<typeof x> => Boolean(x))
        .sort((a, b) => b.score - a.score)[0];
      if (bestEn) {
        const naturalOption = buildNaturalArabicTrackOption({
          sourceRawUrl: bestEn.rawUrl,
          mode: 'en_to_ar',
          title: params.title,
          mediaType,
          cueCount: bestEn.cueCount,
        });
        const translated = await translateEnglishSubToArabicTrack(bestEn);
        if (translated) return [translated, naturalOption];
        const { score: _s, cueCount: _c, decodedText: _d, timingSig: _t, ...enRestClean } = bestEn;
        return [enRestClean, naturalOption];
      }
    }
  }

  return [];
}

interface SpeechInterval {
  start: number;
  end: number;
}

interface SpeechWindow {
  windowStart: number;
  windowEnd: number;
  speechIntervals: SpeechInterval[];
  silenceIntervals: SpeechInterval[];
}

interface StreamAudioTimingProbe {
  durationSec: number;
  firstSpeechOnsetSec: number | null;
  windows: SpeechWindow[];
  expiresAt: number;
}

interface HlsPlaylistTimeline {
  baseUrl: string;
  headers: Record<string, string>;
  durationSec: number;
  segments: Array<{ uri: string; startSec: number; durationSec: number }>;
  initMapUri?: string;
  expiresAt: number;
}

const hlsTimelineCache = new Map<string, HlsPlaylistTimeline>();
const streamAudioProbeCache = new Map<string, StreamAudioTimingProbe>();

async function loadHlsPlaylistTimeline(sourceUrl: string): Promise<HlsPlaylistTimeline | null> {
  if (!sourceUrl.startsWith('/api/stream/hls')) return null;
  const cached = hlsTimelineCache.get(sourceUrl);
  if (cached && cached.expiresAt > Date.now()) return cached;

  try {
    const q = new URL(sourceUrl, 'http://127.0.0.1');
    const rawTarget = q.searchParams.get('url') || '';
    const rawRef = q.searchParams.get('ref') || 'https://player.vidzee.wtf/';
    if (!rawTarget.startsWith('http')) return null;

    const headers = {
      Referer: rawRef,
      Origin: new URL(rawRef).origin,
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
    };

    const mRes = await fetch(rawTarget, { signal: AbortSignal.timeout(4500), headers });
    if (!mRes.ok) return null;
    let playlistText = await mRes.text();
    let baseUrl = mRes.url || rawTarget;
    if (playlistText.includes('#EXT-X-STREAM-INF')) {
      const lines = playlistText.split(/\r?\n/);
      const varUri = lines.find((l) => l.trim() && !l.trim().startsWith('#'));
      if (varUri) {
        const absVar = new URL(varUri.trim(), baseUrl).toString();
        const vRes = await fetch(absVar, { signal: AbortSignal.timeout(4500), headers });
        if (vRes.ok) {
          playlistText = await vRes.text();
          baseUrl = vRes.url || absVar;
        }
      }
    }

    const lines = playlistText.split(/\r?\n/).map((l) => l.trim());
    const segments: Array<{ uri: string; startSec: number; durationSec: number }> = [];
    let nextDur = 0;
    let accSec = 0;
    let initMapUri: string | undefined;

    for (const line of lines) {
      if (!line) continue;
      if (line.startsWith('#EXT-X-MAP:')) {
        const m = line.match(/URI=(["'])([^"']+)\1/i);
        if (m) initMapUri = m[2];
        continue;
      }
      if (line.startsWith('#EXTINF:')) {
        const m = line.match(/#EXTINF:\s*([\d.]+)/i);
        nextDur = m ? parseFloat(m[1]) || 0 : 0;
        continue;
      }
      if (line.startsWith('#')) continue;
      const d = nextDur > 0 ? nextDur : 4;
      segments.push({ uri: line, startSec: accSec, durationSec: d });
      accSec += d;
      nextDur = 0;
    }

    const timeline: HlsPlaylistTimeline = {
      baseUrl,
      headers,
      durationSec: accSec,
      segments,
      initMapUri,
      expiresAt: Date.now() + 15 * 60_000,
    };
    hlsTimelineCache.set(sourceUrl, timeline);
    return timeline;
  } catch {
    return null;
  }
}

async function detectAudioSpeechWindow(
  timeline: HlsPlaylistTimeline,
  targetStartSec: number,
  targetEndSec: number
): Promise<SpeechWindow | null> {
  const segs = timeline.segments.filter(
    (s) => s.startSec + s.durationSec > targetStartSec && s.startSec < targetEndSec
  );
  if (segs.length === 0) return null;

  const pickedSegs = segs.slice(0, 6);
  const winStart = pickedSegs[0].startSec;
  const winEnd = pickedSegs[pickedSegs.length - 1].startSec + pickedSegs[pickedSegs.length - 1].durationSec;

  const parts: Buffer[] = [];
  if (timeline.initMapUri) {
    try {
      const absMap = new URL(timeline.initMapUri, timeline.baseUrl).toString();
      if (absMap !== new URL(pickedSegs[0].uri, timeline.baseUrl).toString()) {
        const mr = await fetch(absMap, { signal: AbortSignal.timeout(3000), headers: timeline.headers });
        if (mr.ok) parts.push(Buffer.from(await mr.arrayBuffer()));
      }
    } catch {
      // ignore init map failure
    }
  }

  const segBufs = await Promise.all(
    pickedSegs.map(async (seg) => {
      try {
        const absS = new URL(seg.uri, timeline.baseUrl).toString();
        const sr = await fetch(absS, { signal: AbortSignal.timeout(3500), headers: timeline.headers });
        if (!sr.ok) return null;
        return stripSpoofedImageHeaderForProbe(Buffer.from(await sr.arrayBuffer()));
      } catch {
        return null;
      }
    })
  );

  for (const b of segBufs) {
    if (b && b.length > 256) parts.push(b);
  }
  if (parts.length === 0) return null;

  const ff = spawnSync(
    'ffmpeg',
    [
      '-i', 'pipe:0',
      '-vn',
      '-af', 'highpass=f=220,lowpass=f=3400,silencedetect=noise=-32dB:d=0.45',
      '-f', 'null', '-',
    ],
    { input: Buffer.concat(parts), timeout: 7000 }
  );
  if (ff.error || (ff.status !== 0 && !ff.stderr?.length)) {
    return null;
  }
  const stderr = ff.stderr?.toString() || '';

  const silenceIntervals: SpeechInterval[] = [];
  let pendingStart: number | null = null;
  for (const line of stderr.split(/\r?\n/)) {
    const sMatch = line.match(/silence_start:\s*([\d.]+)/);
    if (sMatch) {
      pendingStart = parseFloat(sMatch[1]);
      continue;
    }
    const eMatch = line.match(/silence_end:\s*([\d.]+)/);
    if (eMatch) {
      const endLocal = parseFloat(eMatch[1]);
      const startLocal = pendingStart !== null ? pendingStart : 0;
      pendingStart = null;
      if (Number.isFinite(startLocal) && Number.isFinite(endLocal) && endLocal > startLocal) {
        silenceIntervals.push({
          start: winStart + startLocal,
          end: winStart + endLocal,
        });
      }
    }
  }
  if (pendingStart !== null) {
    silenceIntervals.push({ start: winStart + pendingStart, end: winEnd });
  }

  silenceIntervals.sort((a, b) => a.start - b.start);
  const speechIntervals: SpeechInterval[] = [];
  let cursor = winStart;
  for (const sil of silenceIntervals) {
    if (sil.start > cursor + 0.12) {
      speechIntervals.push({ start: cursor, end: sil.start });
    }
    if (sil.end > cursor) cursor = sil.end;
  }
  if (cursor < winEnd - 0.12) {
    speechIntervals.push({ start: cursor, end: winEnd });
  }

  return { windowStart: winStart, windowEnd: winEnd, speechIntervals, silenceIntervals };
}

async function analyzeDirectStreamAudioIntervals(
  sourceUrl: string,
  aroundTimeSec = 0
): Promise<StreamAudioTimingProbe | null> {
  if (!sourceUrl || !sourceUrl.startsWith('/api/stream/hls')) {
    return null;
  }
  const timeBucket = aroundTimeSec > 25 ? Math.round(aroundTimeSec / 15) * 15 : 0;
  const cacheKey = `${sourceUrl}::${timeBucket}`;
  const cached = streamAudioProbeCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached;
  }

  const timeline = await loadHlsPlaylistTimeline(sourceUrl);
  if (!timeline || timeline.segments.length === 0) return null;

  const windowTasks: Array<Promise<SpeechWindow | null>> = [
    detectAudioSpeechWindow(timeline, 0, 28),
  ];
  if (timeBucket > 25 && timeBucket < timeline.durationSec - 3) {
    windowTasks.push(
      detectAudioSpeechWindow(timeline, Math.max(0, timeBucket - 16), timeBucket + 16)
    );
  }

  const resolvedWindows = (await Promise.all(windowTasks)).filter(
    (w): w is SpeechWindow => Boolean(w && (w.speechIntervals.length > 0 || w.silenceIntervals.length > 0))
  );

  let firstSpeechOnsetSec: number | null = null;
  const introWin = resolvedWindows.find((w) => w.windowStart < 1);
  if (introWin && introWin.speechIntervals.length > 0) {
    const first = introWin.speechIntervals[0];
    if (first.start >= 0.4 && first.start <= 25) {
      firstSpeechOnsetSec = Number(first.start.toFixed(2));
    }
  }

  const result: StreamAudioTimingProbe = {
    durationSec: timeline.durationSec,
    firstSpeechOnsetSec,
    windows: resolvedWindows,
    expiresAt: Date.now() + 15 * 60_000,
  };
  streamAudioProbeCache.set(cacheKey, result);
  return result;
}

function parseDialogueCueIntervals(rawText: string): Array<{ start: number; end: number }> {
  const norm = rawText.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const out: Array<{ start: number; end: number }> = [];
  for (const block of norm.split(/\n{2,}/)) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    const tIdx = lines.findIndex((l) => l.includes('-->'));
    if (tIdx === -1) continue;
    const [startRaw, endRest] = lines[tIdx].split('-->');
    if (!startRaw || !endRest) continue;
    const start = parseSubSec(startRaw);
    const end = parseSubSec(endRest.trim().split(/\s+/)[0]);
    const payload = lines.slice(tIdx + 1).join(' ').replace(/<[^>]+>/g, '').trim();
    if (!payload || isNonDialogueSubtitleCue(payload) || end - start < 0.25) continue;
    out.push({ start, end });
  }
  return out.sort((a, b) => a.start - b.start);
}

function intervalOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): number {
  const lo = Math.max(aStart, bStart);
  const hi = Math.min(aEnd, bEnd);
  return hi > lo ? hi - lo : 0;
}

/**
 * Cross-correlates subtitle dialogue cues against FFmpeg-detected audio speech & silence frames.
 * Returns cueShiftSec (shift applied to cue timestamps) and playbackOffsetSec (-cueShiftSec, added to player clock).
 */
function computeAudioSubtitleOffset(
  decodedSubText: string,
  windows: SpeechWindow[]
): {
  cueShiftSec: number;
  playbackOffsetSec: number;
  confidence: number;
} | null {
  if (windows.length === 0) return null;
  const cues = parseDialogueCueIntervals(decodedSubText);
  if (cues.length < 8) return null;

  const evalDelta = (cueDelta: number): number => {
    let score = 0;
    for (const win of windows) {
      const relevant = cues.filter(
        (c) => c.end + cueDelta >= win.windowStart - 1 && c.start + cueDelta <= win.windowEnd + 1
      );
      for (const cue of relevant) {
        const s = cue.start + cueDelta;
        const e = cue.end + cueDelta;
        for (const sp of win.speechIntervals) {
          score += intervalOverlap(s, e, sp.start, sp.end) * 3.0;
          if (Math.abs(s - sp.start) <= 0.4) {
            score += 2.6;
          }
        }
        for (const sil of win.silenceIntervals) {
          if (sil.end - sil.start >= 0.6) {
            score -= intervalOverlap(s, e, sil.start, sil.end) * 2.1;
          }
        }
      }
    }
    return score - Math.abs(cueDelta) * 0.08;
  };

  let bestCueDelta = 0;
  let bestScore = evalDelta(0);
  const zeroScore = bestScore;

  for (let d = -15.0; d <= 15.001; d += 0.2) {
    const rounded = Number(d.toFixed(1));
    const s = evalDelta(rounded);
    if (s > bestScore) {
      bestScore = s;
      bestCueDelta = rounded;
    }
  }

  // Local 0.1s refinement around best peak
  for (let d = bestCueDelta - 0.3; d <= bestCueDelta + 0.301; d += 0.1) {
    const rounded = Number(d.toFixed(1));
    const s = evalDelta(rounded);
    if (s > bestScore) {
      bestScore = s;
      bestCueDelta = rounded;
    }
  }

  const margin = Math.max(0, bestScore - zeroScore);
  const confidence = Math.min(0.98, Number((margin / Math.max(6, bestScore * 0.35 + 4)).toFixed(2)));
  return {
    cueShiftSec: bestCueDelta,
    playbackOffsetSec: Number((-bestCueDelta).toFixed(1)),
    confidence,
  };
}

export async function resyncSubtitlesForMedia(params: {
  imdbId: string;
  tmdbId?: string;
  title?: string;
  mediaType: MediaType;
  seasonNumber?: number;
  episodeNumber?: number;
  preferredLang?: string;
  currentVttUrl?: string;
  currentRawUrl?: string;
  currentTimeSec?: number;
  currentOffsetSec?: number;
  triedVttUrls?: string[];
  sourceUrl?: string;
}): Promise<{
  subtitle: SubtitleTrackOption | null;
  subtitles: SubtitleTrackOption[];
  action: 'shifted' | 'switched' | 'already_synced' | 'unavailable';
  shiftAppliedSec?: number;
  recommendedOffsetSec?: number;
  detectedDelaySec?: number;
  confidence?: number;
  message: string;
}> {
  const [audioProbe, gathered] = await Promise.all([
    params.sourceUrl
      ? analyzeDirectStreamAudioIntervals(params.sourceUrl, params.currentTimeSec || 0)
      : Promise.resolve(null),
    gatherAndRankSubtitles({
      imdbId: params.imdbId,
      tmdbId: params.tmdbId,
      title: params.title,
      mediaType: params.mediaType,
      seasonNumber: params.seasonNumber,
      episodeNumber: params.episodeNumber,
      preferredLang: params.preferredLang,
    }),
  ]);

  const { ranked, enRefs } = gathered;
  if (ranked.length === 0) {
    return {
      subtitle: null,
      subtitles: [],
      action: 'unavailable',
      message: 'لا توجد ملفات ترجمة بديلة متاحة لهذه الحلقة حالياً.',
    };
  }

  const currentTrack =
    ranked.find((t) => t.rawUrl === params.currentRawUrl || t.vttUrl === params.currentVttUrl) ||
    ranked[0];

  // 1) Timeframe cross-correlation between current track cues & actual audio speech intervals around currentTimeSec
  if (audioProbe && audioProbe.windows.length > 0 && currentTrack?.decodedText) {
    const correlation = computeAudioSubtitleOffset(currentTrack.decodedText, audioProbe.windows);
    if (correlation && correlation.confidence >= 0.38 && Math.abs(correlation.playbackOffsetSec) >= 0.3) {
      const currentClean: SubtitleTrackOption = {
        id: currentTrack.id,
        lang: currentTrack.lang,
        label: currentTrack.label,
        rawUrl: currentTrack.rawUrl,
        vttUrl: currentTrack.vttUrl,
        releaseName: currentTrack.releaseName,
        downloads: currentTrack.downloads,
        sourceName: currentTrack.sourceName,
        author: currentTrack.author,
        cueCount: currentTrack.cueCount,
        isPopular: currentTrack.isPopular,
        syncStatus: currentTrack.syncStatus,
      };
      const baseCleanList: SubtitleTrackOption[] = ranked
        .slice(0, 10)
        .map(({ score: _s, decodedText: _d, timingSig: _t, appliedShiftSec: _a, ...rest }) => rest);
      const enSourceCorr = enRefs.find((e) => e.rawUrl && e.cueCount >= 15);
      const cleanList: SubtitleTrackOption[] =
        (params.preferredLang || 'ar').toLowerCase() === 'ar'
          ? [
              baseCleanList[0],
              enSourceCorr
                ? buildNaturalArabicTrackOption({
                    sourceRawUrl: enSourceCorr.rawUrl,
                    mode: 'en_to_ar',
                    title: params.title,
                    mediaType: params.mediaType,
                    cueCount: enSourceCorr.cueCount,
                  })
                : buildNaturalArabicTrackOption({
                    sourceRawUrl: ranked[0].rawUrl,
                    mode: 'polish_ar',
                    title: params.title,
                    mediaType: params.mediaType,
                    cueCount: ranked[0].cueCount,
                    shiftSec: ranked[0].appliedShiftSec || 0,
                  }),
              ...baseCleanList.slice(1),
            ].slice(0, 11)
          : baseCleanList;
      const offsetVal = correlation.playbackOffsetSec;
      return {
        subtitle: currentClean,
        subtitles: cleanList,
        action: 'shifted',
        shiftAppliedSec: correlation.cueShiftSec,
        recommendedOffsetSec: offsetVal,
        detectedDelaySec: offsetVal,
        confidence: correlation.confidence,
        message: `تم تحليل الإطار الزمني للصوت وضبط المزامنة (${
          offsetVal > 0 ? `+${offsetVal}` : offsetVal
        } ث)`,
      };
    }
  }

  const triedSet = new Set(
    [params.currentVttUrl, ...(params.triedVttUrls || [])]
      .filter((u): u is string => typeof u === 'string' && Boolean(u.trim()))
      .map((u) => u.trim())
  );

  // Re-evaluate all ranked tracks with actual stream duration & speech onset
  const reEvaluated = ranked.map((track) => {
    let score = track.score;
    let bestShift = track.appliedShiftSec || 0;

    if (audioProbe && audioProbe.windows.length > 0 && track.decodedText) {
      const corr = computeAudioSubtitleOffset(track.decodedText, audioProbe.windows);
      if (corr && corr.confidence >= 0.42) {
        if (Math.abs(corr.cueShiftSec) <= 0.35) {
          score += 55;
        } else {
          bestShift = corr.cueShiftSec;
          score += 30;
        }
      }
    }

    if (audioProbe && track.timingSig) {
      if (audioProbe.durationSec > 120 && track.timingSig.lastDialogueEnd > audioProbe.durationSec + 25) {
        score -= 40;
      }
      if (audioProbe.firstSpeechOnsetSec !== null && Math.abs(bestShift) < 0.3) {
        const audioDelta = audioProbe.firstSpeechOnsetSec - track.timingSig.firstDialogueStart;
        if (Math.abs(audioDelta) <= 0.45) {
          score += 45;
          bestShift = 0;
        } else if (Math.abs(audioDelta) >= 0.5 && Math.abs(audioDelta) <= 12) {
          const enRef = enRefs[0]?.timingSig;
          const enAgrees =
            !enRef || Math.abs((enRef.firstDialogueStart - track.timingSig.firstDialogueStart) - audioDelta) <= 2.0;
          if (enAgrees) {
            bestShift = Number(audioDelta.toFixed(1));
            score += 25;
          }
        }
      }
    }

    if (enRefs.length > 1 && track.timingSig && Math.abs(bestShift) < 0.4) {
      const altAlign = alignTrackWithReference(track, enRefs[1].timingSig!, audioProbe?.durationSec || 0);
      if (Math.abs(altAlign.autoShiftSec) >= 0.55) {
        bestShift = altAlign.autoShiftSec;
      }
    }

    const nextVttUrl =
      Math.abs(bestShift) >= 0.35
        ? `/api/subtitles/vtt?url=${encodeURIComponent(track.rawUrl)}&shift=${bestShift}`
        : `/api/subtitles/vtt?url=${encodeURIComponent(track.rawUrl)}`;
    const syncStatus =
      Math.abs(bestShift) >= 0.35 ? 'مضبوطة تلقائياً' : track.syncStatus || 'موثّقة';

    return {
      ...track,
      score,
      bestShift,
      vttUrl: nextVttUrl,
      syncStatus,
    };
  });

  reEvaluated.sort((a, b) => b.score - a.score);

  const baseCleanList: SubtitleTrackOption[] = reEvaluated
    .slice(0, 10)
    .map(({ score: _s, decodedText: _d, timingSig: _t, appliedShiftSec: _a, bestShift: _b, ...rest }) => rest);
  const enSourceFinal = enRefs.find((e) => e.rawUrl && e.cueCount >= 15);
  const cleanList: SubtitleTrackOption[] =
    (params.preferredLang || 'ar').toLowerCase() === 'ar'
      ? [
          baseCleanList[0],
          enSourceFinal
            ? buildNaturalArabicTrackOption({
                sourceRawUrl: enSourceFinal.rawUrl,
                mode: 'en_to_ar',
                title: params.title,
                mediaType: params.mediaType,
                cueCount: enSourceFinal.cueCount,
              })
            : buildNaturalArabicTrackOption({
                sourceRawUrl: reEvaluated[0].rawUrl,
                mode: 'polish_ar',
                title: params.title,
                mediaType: params.mediaType,
                cueCount: reEvaluated[0].cueCount,
                shiftSec: reEvaluated[0].bestShift || 0,
              }),
          ...baseCleanList.slice(1),
        ].slice(0, 11)
      : baseCleanList;

  const curTrack = reEvaluated.find(
    (t) => t.vttUrl === params.currentVttUrl || t.rawUrl === params.currentRawUrl
  );

  const untriedDifferentTiming = reEvaluated.find((t) => {
    if (triedSet.has(t.vttUrl)) return false;
    if (!curTrack?.timingSig || !t.timingSig) return true;
    const timingDiff = Math.abs(t.timingSig.firstDialogueStart - curTrack.timingSig.firstDialogueStart);
    const shiftDiff = Math.abs((t.bestShift || 0) - (curTrack.bestShift || 0));
    return timingDiff >= 0.4 || shiftDiff >= 0.4 || t.rawUrl !== curTrack.rawUrl;
  });

  const chosen = untriedDifferentTiming || reEvaluated[0];
  const chosenClean: SubtitleTrackOption = {
    id: chosen.id,
    lang: chosen.lang,
    label: chosen.label,
    rawUrl: chosen.rawUrl,
    vttUrl: chosen.vttUrl,
    releaseName: chosen.releaseName,
    downloads: chosen.downloads,
    sourceName: chosen.sourceName,
    author: chosen.author,
    cueCount: chosen.cueCount,
    isPopular: chosen.isPopular,
    syncStatus: chosen.syncStatus,
  };

  if (chosen.vttUrl === params.currentVttUrl && Math.abs(params.currentOffsetSec || 0) < 0.2) {
    return {
      subtitle: chosenClean,
      subtitles: cleanList,
      action: 'already_synced',
      recommendedOffsetSec: 0,
      confidence: 0.75,
      message: 'الترجمة مضبوطة بالفعل على أدق توقيت متزامن مع الصوت.',
    };
  }

  const didShift = Math.abs(chosen.bestShift || 0) >= 0.35;
  const recOffset = didShift ? Number((-(chosen.bestShift || 0)).toFixed(1)) : 0;
  return {
    subtitle: chosenClean,
    subtitles: cleanList,
    action: didShift ? 'shifted' : 'switched',
    shiftAppliedSec: didShift ? chosen.bestShift : undefined,
    recommendedOffsetSec: recOffset,
    detectedDelaySec: recOffset,
    confidence: 0.82,
    message: didShift
      ? `تم ضبط المزامنة تلقائياً (${recOffset > 0 ? `+${recOffset}` : recOffset} ث)`
      : 'تم التبديل تلقائياً لنسخة ترجمة أكثر دقة في التوقيت.',
  };
}
