import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  Loader2,
  Play,
} from 'lucide-react';
import type {
  EpisodeItem,
  LibraryMedia,
  MediaType,
  SeasonData,
  SourceType,
  SubtitleTrackOption,
  WebSourceLink,
} from '../types/media';
import {
  apiFetch,
  getDeviceLabel,
  getOrCreateDeviceId,
  isSessionExpired,
  refreshActiveSession,
  reportTelemetryEvent,
  useSessionStatus,
} from '../lib/apiClient';
import { logSilentActivity, updateCurrentWatching } from '../lib/firebase';
import { formatPlaybackTime, normalizeVideoSource } from '../lib/formatTime';
import { t, translateResyncMessage, type AppLang } from '../lib/i18n';
import {
  computeSourceKey,
  loadChosenSubtitleTrack,
  saveChosenSubtitleTrack,
} from '../lib/subtitleAlignment';
import { NyxoPlayer, type SourceErrorKind } from './NyxoPlayer';

const LEGACY_BLOCKED_EMBED_RE =
  /youtube\.com|youtu\.be|nontongo\.win|smashystream\.com|vidrock\.net|mapple\.fun|vidfast\.vc|vidsrc\.to|111movies\.com|vidsrc\.me|autoembed\.co|autoembed\.me|vidfast\.pro|vidsrc\.su|vidnest\.fun|2embed\.cc|vidsrc\.wtf|cinemaos\.tech|vidsrc\.ru|vidlink\.pro|vaplayer\.ru/i;

interface WatchViewProps {
  media: LibraryMedia;
  seasons: SeasonData[];
  isLoadingSeasons: boolean;
  initialSeasonNumber: number;
  initialEpisodeNumber: number;
  lang: AppLang;
  userId?: string;
  username?: string;
  isReauthenticatingSession?: boolean;
  reauthError?: string;
  onReauthenticateSession?: () => Promise<boolean>;
  onBackToShow: () => void;
  onBackToLibrary: () => void;
  onSaveProgress: (
    mediaId: string,
    seasonNumber: number,
    episodeNumber: number,
    episodeTitle: string,
    positionSeconds: number,
    durationSeconds: number,
    isFinalEpisode?: boolean
  ) => Promise<void>;
  onSaveEpisodeSource: (
    mediaId: string,
    seasonId: string,
    episodes: EpisodeItem[]
  ) => Promise<void>;
}

export function WatchView({
  media,
  seasons,
  isLoadingSeasons,
  initialSeasonNumber,
  initialEpisodeNumber,
  lang,
  userId,
  username,
  isReauthenticatingSession = false,
  reauthError = '',
  onReauthenticateSession,
  onBackToShow,
  onBackToLibrary,
  onSaveProgress,
  onSaveEpisodeSource,
}: WatchViewProps) {
  const sessionStatus = useSessionStatus();
  const prevSessionStatusRef = useRef(sessionStatus);
  const [activeSeasonNum, setActiveSeasonNum] = useState(initialSeasonNumber || 1);
  const [activeEpisodeNum, setActiveEpisodeNum] = useState(initialEpisodeNumber || 1);
  const [browsingSeasonNum, setBrowsingSeasonNum] = useState(initialSeasonNumber || 1);

  const [isSearchingSources, setIsSearchingSources] = useState(false);
  const [needsFreshSourcesAfterReauth, setNeedsFreshSourcesAfterReauth] = useState(
    sessionStatus === 'expired'
  );
  const [sourceErrorKind, setSourceErrorKind] = useState<SourceErrorKind>('none');
  const [unairedAirDate, setUnairedAirDate] = useState('');
  const [sourceRetryNonce, setSourceRetryNonce] = useState(0);
  const [webSources, setWebSources] = useState<WebSourceLink[]>([]);
  const [availableSubtitles, setAvailableSubtitles] = useState<SubtitleTrackOption[]>([]);
  const [subtitleListFailed, setSubtitleListFailed] = useState(false);
  const [manualPickedUrl, setManualPickedUrl] = useState<string | null>(null);
  const [resyncedSubUrl, setResyncedSubUrl] = useState<string | null>(null);
  const [isChangingSubLang, setIsChangingSubLang] = useState(false);
  const [isResyncingSubtitles, setIsResyncingSubtitles] = useState(false);
  const [preferredSubLang, setPreferredSubLang] = useState('ar');
  const preferredSubLangRef = useRef(preferredSubLang);
  preferredSubLangRef.current = preferredSubLang;
  const failedSourceUrlsRef = useRef<Set<string>>(new Set());
  const userDismissedSourceUrlsRef = useRef<Set<string>>(new Set());
  const lastEpisodeIdentityRef = useRef<string>('');
  const triedSubUrlsRef = useRef<Set<string>>(new Set());

  // Arabic-origin is taken only from stored data that says so explicitly. It is never inferred
  // from an Arabic title: that inference denied subtitles to every hand-added and bulk-imported
  // Arabic-titled item. Manual and bulk imports must declare it (see the note in the patch report).
  const isArabicOrigin = Boolean(
    media.originalLanguage === 'ar' ||
      (!media.originalLanguage &&
        (/النسخة الأصلية\s*\(\s*عربي\s*\)|عربي\s*أصلي|Original\s*\(\s*Arabic\s*\)/i.test(
          media.subtitleLanguage || ''
        ) ||
          media.provider?.includes('المحتوى العربي') ||
          media.provider?.includes('Arabic Content')))
  );

  useEffect(() => {
    setActiveSeasonNum(initialSeasonNumber || 1);
    setActiveEpisodeNum(initialEpisodeNumber || 1);
    setBrowsingSeasonNum(initialSeasonNumber || 1);
  }, [media.id, initialSeasonNumber, initialEpisodeNumber]);

  const effectiveSeasons = useMemo<SeasonData[]>(() => {
    if (seasons.length > 0) return seasons;
    if (isLoadingSeasons) return [];
    return [
      {
        id: 'season_1',
        seasonNumber: 1,
        title: media.title,
        year: media.year,
        episodeCount: 1,
        subtitleStatus: media.subtitleLanguage || 'مترجم للعربية',
        episodes: [
          {
            number: 1,
            title: media.title,
            durationSeconds:
              media.lastDurationSeconds ||
              media.runtimeSeconds ||
              (media.mediaType === 'movie' ? 7200 : 1440),
            streamUrl: '',
            embedUrl: '',
            subtitleUrl: '',
            sourceType: 'embed',
            airDate: String(media.year || ''),
          },
        ],
      },
    ];
  }, [seasons, isLoadingSeasons, media]);

  const flatPlaylist = useMemo(() => {
    const list: Array<{ season: SeasonData; episode: EpisodeItem }> = [];
    for (const season of effectiveSeasons) {
      for (const episode of season.episodes) {
        list.push({ season, episode });
      }
    }
    return list;
  }, [effectiveSeasons]);

  const currentSeason =
    effectiveSeasons.find((s) => s.seasonNumber === activeSeasonNum) || effectiveSeasons[0];
  const browsingSeason =
    effectiveSeasons.find((s) => s.seasonNumber === browsingSeasonNum) || currentSeason;
  const isBrowsingSubMovie = Boolean(
    browsingSeason && browsingSeason.seasonNumber >= 100 && browsingSeason.seasonNumber < 150
  );
  const currentEpisode: EpisodeItem | undefined =
    currentSeason?.episodes.find((e) => e.number === activeEpisodeNum) ||
    currentSeason?.episodes[0];

  const currentIndex = flatPlaylist.findIndex(
    (entry) =>
      entry.season.seasonNumber === currentSeason?.seasonNumber &&
      entry.episode.number === currentEpisode?.number
  );
  const prevItem = currentIndex > 0 ? flatPlaylist[currentIndex - 1] : null;
  const nextItem =
    currentIndex >= 0 && currentIndex < flatPlaylist.length - 1
      ? flatPlaylist[currentIndex + 1]
      : null;

  const isSubMovie = Boolean(
    currentSeason && currentSeason.seasonNumber >= 100 && currentSeason.seasonNumber < 150
  );
  const effectiveWatchMediaType: MediaType = isSubMovie ? 'movie' : media.mediaType;
  const epImdbId = currentEpisode?.imdbId || media.imdbId || '';
  const epTmdbId = currentEpisode?.tmdbId || media.tmdbId || '';
  const epSubTitleQuery =
    isSubMovie || currentEpisode?.imdbId ? currentEpisode?.title || media.title : media.title;

  const streamSeasonNumber =
    currentEpisode?.streamSeason ?? currentSeason?.seasonNumber ?? 1;
  const streamEpisodeNumber =
    currentEpisode?.streamEpisode ?? currentEpisode?.number ?? 1;

  // Silent reporting of currently watched work & any source errors (invisible to user)
  useEffect(() => {
    if (!currentEpisode) return;
    const watchMeta =
      media.mediaType === 'movie'
        ? `${media.year}`
        : `S${currentSeason?.seasonNumber || 1}E${currentEpisode.number}`;
    if (userId) {
      void updateCurrentWatching(userId, media.title, watchMeta);
      void logSilentActivity({
        uid: userId,
        username: username || 'user',
        eventType: 'watching',
        summary: `Watching ${media.title} (${watchMeta})`,
        deviceId: getOrCreateDeviceId(),
        deviceLabel: getDeviceLabel(),
      });
    }
    void reportTelemetryEvent({
      eventType: 'watching',
      summary: `Watching ${media.title} (${watchMeta})`,
      watchingTitle: media.title,
      watchingMeta: watchMeta,
    });
  }, [media.id, media.title, media.mediaType, media.year, currentSeason?.seasonNumber, currentEpisode?.number, userId, username]);

  // Auto-re-fetch fresh sources whenever session recovers from expired before resuming playback
  useEffect(() => {
    const prev = prevSessionStatusRef.current;
    prevSessionStatusRef.current = sessionStatus;
    if (sessionStatus === 'expired') {
      setNeedsFreshSourcesAfterReauth(true);
      return;
    }
    if (sessionStatus === 'active' && prev === 'expired') {
      setNeedsFreshSourcesAfterReauth(true);
      setManualPickedUrl(null);
      failedSourceUrlsRef.current.clear();
      userDismissedSourceUrlsRef.current.clear();
      setWebSources([]);
      setSourceErrorKind('none');
      setIsSearchingSources(true);
      setSourceRetryNonce((n) => n + 1);
    }
  }, [sessionStatus]);

  // Auto-discover & probe verified working servers + verified automatic subtitles for this episode
  useEffect(() => {
    if (!currentEpisode) return;
    let cancelled = false;

    const loadSourcesAndSubtitles = async () => {
      setIsSearchingSources(true);
      setSourceErrorKind('none');
      setUnairedAirDate('');
      setWebSources([]);
      try {
        const refreshOutcome = await refreshActiveSession({ force: true });
        if (cancelled) return;
        if (refreshOutcome === 'expired') {
          setSourceErrorKind('session_expired');
          return;
        }
        if (refreshOutcome === 'network_error') {
          setNeedsFreshSourcesAfterReauth(false);
          setSourceErrorKind('network_or_upstream');
          return;
        }

        const [srcRes, subRes] = await Promise.all([
          apiFetch('/api/media/find-sources', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              title: epSubTitleQuery,
              mediaType: effectiveWatchMediaType,
              imdbId: epImdbId,
              tmdbId: epTmdbId,
              externalId: media.externalId,
              anilistId: currentEpisode?.anilistId,
              anilistEpisode: currentEpisode?.anilistEpisode,
              seasonNumber: streamSeasonNumber,
              episodeNumber: streamEpisodeNumber,
              subtitleLanguage: media.subtitleLanguage,
              preferredLang: preferredSubLangRef.current,
              isArabicOrigin,
              originalLanguage:
                media.originalLanguage || (media.mediaType === 'anime' ? 'ja' : undefined),
            }),
          }).then(async (r) => {
            const payload = await r.json().catch(() => ({}));
            if (r.status === 401 || payload?.sessionExpired || payload?.requiresAuth) {
              throw new Error('__SESSION_EXPIRED__');
            }
            if (!r.ok) {
              throw new Error('__NETWORK_OR_UPSTREAM__');
            }
            return payload;
          }),
          !isArabicOrigin
            ? apiFetch('/api/media/subtitles', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  imdbId: epImdbId,
                  tmdbId: epTmdbId,
                  title: epSubTitleQuery,
                  mediaType: effectiveWatchMediaType,
                  seasonNumber: streamSeasonNumber,
                  episodeNumber: streamEpisodeNumber,
                  preferredLang: preferredSubLangRef.current,
                }),
              })
                .then(async (r) => {
                  if (!r.ok) return { subtitles: [], failed: true };
                  const payload = await r.json().catch(() => null);
                  if (!payload || !Array.isArray(payload.subtitles)) {
                    return { subtitles: [], failed: true };
                  }
                  return {
                    subtitles: payload.subtitles as SubtitleTrackOption[],
                    failed: false,
                  };
                })
                .catch(() => ({ subtitles: [], failed: true }))
            : Promise.resolve({ subtitles: [] as SubtitleTrackOption[], failed: false }),
        ]);
        if (!cancelled) {
          const fetchedSources = Array.isArray(srcRes?.sources) ? srcRes.sources : [];
          setWebSources(fetchedSources);
          setNeedsFreshSourcesAfterReauth(false);
          const epAir = currentEpisode?.airDate;
          const todayIso = new Date().toISOString().slice(0, 10);
          const isFutureEp = Boolean(
            epAir && /^\d{4}-\d{2}-\d{2}$/.test(epAir) && epAir > todayIso
          );
          if (fetchedSources.length === 0) {
            if (srcRes?.upstreamFailed) {
              setSourceErrorKind('network_or_upstream');
            } else if (isFutureEp && epAir) {
              setUnairedAirDate(epAir);
              setSourceErrorKind('unaired');
            } else {
              setSourceErrorKind('no_sources');
            }
            if (!isFutureEp) {
              const errMeta = `${media.title} S${streamSeasonNumber}E${streamEpisodeNumber}`;
              void reportTelemetryEvent({
                eventType: 'source_error',
                summary: `No stream sources found for ${errMeta}`,
              });
              if (userId) {
                void logSilentActivity({
                  uid: userId,
                  username: username || 'user',
                  eventType: 'source_error',
                  summary: `No working sources found: ${errMeta}`,
                  deviceId: getOrCreateDeviceId(),
                  deviceLabel: getDeviceLabel(),
                });
              }
            }
          } else {
            setSourceErrorKind('none');
          }
          setAvailableSubtitles(Array.isArray(subRes?.subtitles) ? subRes.subtitles : []);
          setSubtitleListFailed(Boolean(subRes?.failed));
        }
      } catch (err) {
        if (!cancelled) {
          setWebSources([]);
          const tag = err instanceof Error ? err.message : '';
          if (tag === '__SESSION_EXPIRED__' || isSessionExpired()) {
            setSourceErrorKind('session_expired');
          } else {
            setNeedsFreshSourcesAfterReauth(false);
            setSourceErrorKind('network_or_upstream');
            void reportTelemetryEvent({
              eventType: 'source_error',
              summary: `Stream discovery error: ${media.title} S${streamSeasonNumber}E${streamEpisodeNumber}`,
            });
          }
        }
      } finally {
        if (!cancelled) setIsSearchingSources(false);
      }
    };

    const nextEpisodeIdentity = `${media.id}::s${streamSeasonNumber}e${streamEpisodeNumber}`;
    if (lastEpisodeIdentityRef.current !== nextEpisodeIdentity) {
      lastEpisodeIdentityRef.current = nextEpisodeIdentity;
      setManualPickedUrl(null);
      failedSourceUrlsRef.current.clear();
      userDismissedSourceUrlsRef.current.clear();
    }
    setResyncedSubUrl(null);
    triedSubUrlsRef.current.clear();
    loadSourcesAndSubtitles();
    return () => {
      cancelled = true;
    };
  }, [
    media.id,
    media.title,
    media.mediaType,
    media.imdbId,
    media.tmdbId,
    media.externalId,
    media.subtitleLanguage,
    effectiveWatchMediaType,
    epImdbId,
    epTmdbId,
    epSubTitleQuery,
    isArabicOrigin,
    streamSeasonNumber,
    streamEpisodeNumber,
    currentEpisode?.number,
    currentEpisode?.anilistId,
    currentEpisode?.anilistEpisode,
    sourceRetryNonce,
    userId,
    username,
  ]);

  const handleSelectEpisode = (seasonNum: number, ep: EpisodeItem) => {
    setActiveSeasonNum(seasonNum);
    setActiveEpisodeNum(ep.number);
    setBrowsingSeasonNum(seasonNum);
    const keepSavedSeconds =
      media.lastWatchedSeason === seasonNum &&
      media.lastWatchedEpisode === ep.number
        ? media.lastPositionSeconds
        : 0;
    onSaveProgress(
      media.id,
      seasonNum,
      ep.number,
      ep.title,
      keepSavedSeconds,
      ep.durationSeconds || 1440
    );
  };

  const handleManualSearchSources = async () => {
    if (!currentEpisode || isSearchingSources) return;
    setIsSearchingSources(true);
    setSourceErrorKind('none');
    setUnairedAirDate('');
    try {
      const refreshOutcome = await refreshActiveSession({ force: true });
      if (refreshOutcome === 'expired') {
        setWebSources([]);
        setSourceErrorKind('session_expired');
        return;
      }
      if (refreshOutcome === 'network_error') {
        setWebSources([]);
        setSourceErrorKind('network_or_upstream');
        return;
      }

      const res = await apiFetch('/api/media/find-sources', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: epSubTitleQuery,
          mediaType: effectiveWatchMediaType,
          imdbId: epImdbId,
          tmdbId: epTmdbId,
          externalId: media.externalId,
          anilistId: currentEpisode?.anilistId,
          anilistEpisode: currentEpisode?.anilistEpisode,
          seasonNumber: streamSeasonNumber,
          episodeNumber: streamEpisodeNumber,
          subtitleLanguage: media.subtitleLanguage,
          preferredLang: preferredSubLang,
          isArabicOrigin,
          originalLanguage:
            media.originalLanguage || (media.mediaType === 'anime' ? 'ja' : undefined),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 401 || data?.sessionExpired || data?.requiresAuth || isSessionExpired()) {
        setWebSources([]);
        setSourceErrorKind('session_expired');
        return;
      }
      if (!res.ok) {
        setWebSources([]);
        setSourceErrorKind('network_or_upstream');
        return;
      }
      const nextSources = Array.isArray(data.sources) ? data.sources : [];
      setWebSources(nextSources);
      failedSourceUrlsRef.current.clear();
      userDismissedSourceUrlsRef.current.clear();
      setManualPickedUrl((prev) =>
        prev && nextSources.some((s: WebSourceLink) => s.url === prev) ? prev : null
      );
      if (nextSources.length === 0) {
        if (data?.upstreamFailed) {
          setSourceErrorKind('network_or_upstream');
        } else {
          const epAir = currentEpisode?.airDate;
          const todayIso = new Date().toISOString().slice(0, 10);
          if (epAir && /^\d{4}-\d{2}-\d{2}$/.test(epAir) && epAir > todayIso) {
            setUnairedAirDate(epAir);
            setSourceErrorKind('unaired');
          } else {
            setSourceErrorKind('no_sources');
          }
        }
      } else {
        setSourceErrorKind('none');
      }
    } catch {
      setSourceErrorKind(isSessionExpired() ? 'session_expired' : 'network_or_upstream');
    } finally {
      setIsSearchingSources(false);
    }
  };

  const handleChangeSubtitleLang = async (
    subLang: string
  ): Promise<{ ok: boolean; message?: string }> => {
    if (!currentEpisode || isArabicOrigin || isChangingSubLang) return { ok: false };
    const previousLang = preferredSubLang;
    setPreferredSubLang(subLang);
    setIsChangingSubLang(true);
    try {
      const res = await apiFetch('/api/media/subtitles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          imdbId: epImdbId,
          tmdbId: epTmdbId,
          title: epSubTitleQuery,
          mediaType: effectiveWatchMediaType,
          seasonNumber: streamSeasonNumber,
          episodeNumber: streamEpisodeNumber,
          preferredLang: subLang,
        }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && Array.isArray(data?.subtitles)) {
        setAvailableSubtitles(data.subtitles);
        return { ok: true };
      }
      setPreferredSubLang(previousLang);
      return {
        ok: false,
        message: t(
          lang,
          'تعذر تحميل التراجم لهذه اللغة — تم الإبقاء على الترجمة الحالية.',
          'Could not load subtitles for that language — kept the current track.'
        ),
      };
    } catch {
      setPreferredSubLang(previousLang);
      return {
        ok: false,
        message: t(
          lang,
          'تعذر تحميل التراجم لهذه اللغة — تم الإبقاء على الترجمة الحالية.',
          'Could not load subtitles for that language — kept the current track.'
        ),
      };
    } finally {
      setIsChangingSubLang(false);
    }
  };

  const handleUpdateSource = async (
    url: string,
    sourceType: SourceType,
    subtitleUrl?: string
  ) => {
    if (!currentSeason || !currentEpisode) return;
    if (url && url !== activeSourceUrl) {
      if (activeSourceUrl) {
        userDismissedSourceUrlsRef.current.add(activeSourceUrl);
      }
      userDismissedSourceUrlsRef.current.delete(url);
      failedSourceUrlsRef.current.delete(url);
      setManualPickedUrl(url);
    }
    const updatedEpisodes = currentSeason.episodes.map((ep) => {
      if (ep.number !== currentEpisode.number) return ep;
      return {
        ...ep,
        streamUrl: sourceType === 'video' ? url : '',
        embedUrl: sourceType !== 'video' ? url : '',
        sourceType,
        subtitleUrl: subtitleUrl ?? ep.subtitleUrl,
      };
    });
    await onSaveEpisodeSource(media.id, currentSeason.id, updatedEpisodes);
  };

  const isDirectUserImportedWork = media.provider === 'رابط مباشر';
  const isLegacyBlockedEmbed = LEGACY_BLOCKED_EMBED_RE.test(
    currentEpisode?.embedUrl || ''
  );
  const safeStoredEmbed =
    currentEpisode?.embedUrl && !isLegacyBlockedEmbed && isDirectUserImportedWork
      ? currentEpisode.embedUrl
      : '';

  const customStoredStream =
    currentEpisode?.streamUrl && !/^\/api\/stream\//i.test(currentEpisode.streamUrl)
      ? currentEpisode.streamUrl
      : '';
  const firstVerifiedServer = webSources[0];

  const rawActiveSourceUrl =
    manualPickedUrl ||
    customStoredStream ||
    firstVerifiedServer?.url ||
    safeStoredEmbed ||
    '';
  const activeSourceUrl = needsFreshSourcesAfterReauth ? '' : rawActiveSourceUrl;

  const pickedWebSource = manualPickedUrl
    ? webSources.find((s) => s.url === manualPickedUrl)
    : undefined;

  const activeSourceType: SourceType = manualPickedUrl
    ? pickedWebSource?.sourceType || normalizeVideoSource(manualPickedUrl).sourceType
    : customStoredStream
    ? normalizeVideoSource(customStoredStream).sourceType
    : firstVerifiedServer
    ? firstVerifiedServer.sourceType
    : safeStoredEmbed
    ? currentEpisode?.sourceType || 'embed'
    : 'embed';

  const watchMediaKey = `${media.id}::s${streamSeasonNumber}e${streamEpisodeNumber}`;
  const activeSourceKey = computeSourceKey(activeSourceUrl);
  const savedChosenTrack = useMemo(
    () => loadChosenSubtitleTrack(watchMediaKey, activeSourceKey),
    [watchMediaKey, activeSourceKey, resyncedSubUrl, availableSubtitles.length]
  );
  const matchedSavedTrack = savedChosenTrack
    ? availableSubtitles.find(
        (s) =>
          (savedChosenTrack.id && s.id === savedChosenTrack.id) ||
          s.vttUrl === savedChosenTrack.vttUrl ||
          (savedChosenTrack.rawUrl && s.rawUrl === savedChosenTrack.rawUrl)
      )
    : undefined;

  const activeSubtitleUrl =
    resyncedSubUrl ||
    matchedSavedTrack?.vttUrl ||
    savedChosenTrack?.vttUrl ||
    currentEpisode?.subtitleUrl ||
    availableSubtitles.find((s) => s.lang === preferredSubLang)?.vttUrl ||
    availableSubtitles[0]?.vttUrl ||
    '';

  const handleResyncSubtitles = useCallback(
    async (opts?: {
      cueIntervals?: Array<{ start: number; end: number }>;
      allowSwitch?: boolean;
      hasManualAlignment?: boolean;
      silent?: boolean;
    }) => {
      if (!currentEpisode || isArabicOrigin) {
        return {
          ok: false,
          status: 'error' as const,
          reason: 'unavailable',
          message: t(lang, 'لا يتوفر ضبط مزامنة للعمل الحالي.', 'Sync unavailable for this title.'),
        };
      }
      if (!opts?.silent) setIsResyncingSubtitles(true);
      try {
        const matchedTrack = availableSubtitles.find((s) => s.vttUrl === activeSubtitleUrl);
        const res = await apiFetch('/api/media/subtitles/resync', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            mediaId: media.id,
            imdbId: epImdbId,
            tmdbId: epTmdbId,
            title: epSubTitleQuery,
            mediaType: effectiveWatchMediaType,
            seasonNumber: streamSeasonNumber,
            episodeNumber: streamEpisodeNumber,
            preferredLang: preferredSubLang,
            subtitleId: matchedTrack?.id || '',
            vttUrl: activeSubtitleUrl,
            rawUrl: matchedTrack?.rawUrl || '',
            streamUrl: activeSourceType === 'video' ? activeSourceUrl : '',
            cueIntervals: opts?.cueIntervals,
            candidateSubtitles: availableSubtitles,
            allowSwitch: Boolean(opts?.allowSwitch),
            hasManualAlignment: Boolean(opts?.hasManualAlignment),
          }),
        });
        let data = await res.json().catch(() => ({}));

        // Poll async background job when server takes > 5s
        if (data?.status === 'pending' && typeof data.jobId === 'string' && data.jobId) {
          const jobId = data.jobId;
          for (let attempt = 0; attempt < 38; attempt++) {
            await new Promise<void>((resolve) => window.setTimeout(resolve, 1200));
            const statusRes = await apiFetch(
              `/api/media/subtitles/resync/status?jobId=${encodeURIComponent(jobId)}`
            );
            const statusData = await statusRes.json().catch(() => ({}));
            if (statusRes.status === 404) {
              data = {
                status: 'error',
                reason: 'audio_unreachable',
                message:
                  typeof statusData?.error === 'string'
                    ? statusData.error
                    : 'طلب المزامنة غير موجود أو انتهت صلاحيته.',
              };
              break;
            }
            if (statusData?.status === 'done' || statusData?.status === 'error') {
              data = statusData;
              break;
            }
          }
          if (data?.status === 'pending') {
            data = {
              status: 'error',
              reason: 'audio_unreachable',
              message: 'تعذّر ضبط الترجمة لهذا المصدر',
            };
          }
        }

        if (Array.isArray(data?.subtitles) && data.subtitles.length > 0) {
          setAvailableSubtitles(data.subtitles);
        }

        const switchedTrack =
          (data?.switchedSubtitle || data?.action === 'switched') &&
          data?.subtitle &&
          typeof data.subtitle.vttUrl === 'string' &&
          data.subtitle.vttUrl
            ? (data.subtitle as SubtitleTrackOption)
            : null;

        if (data?.status === 'done' && Array.isArray(data.anchors)) {
          return {
            ok: true,
            status: 'done' as const,
            action: typeof data.action === 'string' ? data.action : 'aligned',
            switchedSubtitle: Boolean(switchedTrack),
            switchedTrack,
            anchors: data.anchors,
            scale: typeof data.scale === 'number' ? data.scale : 1,
            offsetSec: typeof data.offsetSec === 'number' ? data.offsetSec : 0,
            residualSec: typeof data.residualSec === 'number' ? data.residualSec : undefined,
            score1: typeof data.score1 === 'number' ? data.score1 : undefined,
            confidence: typeof data.confidence === 'number' ? data.confidence : 0,
            cached: Boolean(data.cached),
            message: translateResyncMessage(
              typeof data.message === 'string' ? data.message : '',
              lang
            ),
          };
        }

        return {
          ok: false,
          status: 'error' as const,
          action: typeof data?.action === 'string' ? data.action : 'unavailable',
          reason: typeof data?.reason === 'string' ? data.reason : 'audio_unreachable',
          switchedSubtitle: false,
          switchedTrack: null,
          message: translateResyncMessage(
            typeof data?.message === 'string'
              ? data.message
              : 'تعذّر ضبط الترجمة لهذا المصدر',
            lang
          ),
        };
      } catch {
        return {
          ok: false,
          status: 'error' as const,
          reason: 'audio_unreachable',
          message: t(
            lang,
            'تعذّر ضبط الترجمة لهذا المصدر',
            'Could not align subtitles for this source'
          ),
        };
      } finally {
        if (!opts?.silent) setIsResyncingSubtitles(false);
      }
    },
    [
      currentEpisode,
      isArabicOrigin,
      activeSubtitleUrl,
      availableSubtitles,
      media.id,
      epImdbId,
      epTmdbId,
      epSubTitleQuery,
      effectiveWatchMediaType,
      streamSeasonNumber,
      streamEpisodeNumber,
      preferredSubLang,
      activeSourceType,
      activeSourceUrl,
      watchMediaKey,
      activeSourceKey,
      lang,
    ]
  );

  const isResumingSameEpisode =
    media.lastPositionSeconds > 10 &&
    media.lastWatchedSeason === currentSeason?.seasonNumber &&
    media.lastWatchedEpisode === currentEpisode?.number;

  const episodeBadge =
    media.mediaType === 'movie'
      ? `${media.year}`
      : isSubMovie
      ? `${t(lang, 'فيلم مرتبط', 'Related Movie')} · ${currentSeason?.year || media.year}`
      : `${t(lang, 'الموسم', 'Season')} ${currentSeason?.seasonNumber || 1} · ${t(
          lang,
          'الحلقة',
          'Episode'
        )} ${currentEpisode?.number || 1}`;

  return (
    <div className="mx-auto max-w-6xl space-y-5 sm:space-y-6">
      {/* Watch Page Top Bar */}
      <div
        aria-hidden={sessionStatus === 'expired'}
        inert={sessionStatus === 'expired'}
        className={`flex flex-wrap items-center justify-between gap-3 border-b border-[color:var(--nyxo-border)] pb-4 transition-opacity ${
          sessionStatus === 'expired' ? 'pointer-events-none select-none opacity-35' : ''
        }`}
      >
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <button
            type="button"
            onClick={onBackToShow}
            className="nyxo-ease inline-flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] px-3.5 py-2 text-xs font-semibold text-[color:var(--nyxo-text)] transition duration-200 hover:border-[color:var(--nyxo-border-strong)] hover:bg-[color:var(--nyxo-surface-2)] sm:min-h-[40px]"
          >
            {lang === 'ar' ? <ArrowRight className="h-4 w-4" /> : <ArrowLeft className="h-4 w-4" />}
            <span>{t(lang, 'تفاصيل العمل', 'Details')}</span>
          </button>

          <button
            type="button"
            onClick={onBackToLibrary}
            className="hidden min-h-[40px] shrink-0 rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] px-3.5 py-2 text-xs text-[color:var(--nyxo-text-muted)] transition hover:border-[color:var(--nyxo-border-strong)] hover:text-[color:var(--nyxo-text)] sm:inline-flex sm:items-center"
          >
            {t(lang, 'المكتبة', 'Library')}
          </button>

          <div className="min-w-0">
            <h1 className="truncate text-base font-extrabold text-[color:var(--nyxo-text)] sm:text-lg">
              {media.title}
            </h1>
            <p className="truncate text-xs text-[color:var(--nyxo-text-muted)]">
              {media.mediaType === 'movie'
                ? t(lang, 'الفيلم الكامل', 'Full Movie')
                : isSubMovie
                ? `${t(lang, 'فيلم مرتبط', 'Related Movie')} — ${currentEpisode?.title || currentSeason?.title}`
                : `${t(lang, 'الموسم', 'Season')} ${currentSeason?.seasonNumber || 1} · ${t(
                    lang,
                    'الحلقة',
                    'Episode'
                  )} ${currentEpisode?.number || 1}${
                    currentEpisode?.title ? ` — ${currentEpisode.title}` : ''
                  }`}
            </p>
          </div>
        </div>

        {/* Next / Previous Episode Navigation */}
        {media.mediaType !== 'movie' && seasons.length > 0 && (
          <div className="flex w-full items-center gap-2 sm:w-auto">
            <button
              type="button"
              disabled={!prevItem}
              onClick={() =>
                prevItem && handleSelectEpisode(prevItem.season.seasonNumber, prevItem.episode)
              }
              className="nyxo-ease inline-flex min-h-[44px] flex-1 items-center justify-center gap-1 rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] px-3.5 py-2 text-xs font-medium text-[color:var(--nyxo-text)] transition duration-200 hover:border-[color:var(--nyxo-border-strong)] disabled:cursor-not-allowed disabled:opacity-40 whitespace-nowrap sm:min-h-[40px] sm:flex-none"
            >
              {lang === 'ar' ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronLeft className="h-3.5 w-3.5" />}
              <span>{t(lang, 'السابقة', 'Previous')}</span>
            </button>

            <button
              type="button"
              disabled={!nextItem}
              onClick={() =>
                nextItem && handleSelectEpisode(nextItem.season.seasonNumber, nextItem.episode)
              }
              className="nyxo-ease inline-flex min-h-[44px] flex-1 items-center justify-center gap-1 rounded-[var(--nyxo-radius-control)] bg-[color:var(--nyxo-accent)] px-4 py-2 text-xs font-bold text-[color:var(--nyxo-accent-fg)] transition duration-200 hover:bg-[color:var(--nyxo-accent-hover)] disabled:cursor-not-allowed disabled:opacity-40 whitespace-nowrap sm:min-h-[40px] sm:flex-none"
            >
              <span>{t(lang, 'التالية', 'Next')}</span>
              {lang === 'ar' ? <ChevronLeft className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            </button>
          </div>
        )}
      </div>

      {/* Focused Theater Player */}
      {isLoadingSeasons || !currentEpisode ? (
        <div className="flex aspect-video w-full items-center justify-center rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border)] bg-black">
          <div className="flex items-center gap-2 text-xs text-[color:var(--nyxo-text-muted)]">
            <Loader2 className="h-5 w-5 animate-spin text-[color:var(--nyxo-accent)]" />
            <span>{t(lang, 'جاري تحضير المشاهدة...', 'Preparing playback...')}</span>
          </div>
        </div>
      ) : (
        <NyxoPlayer
          title={media.title}
          mediaKey={`${media.id}::s${streamSeasonNumber}e${streamEpisodeNumber}`}
          userId={userId}
          episodeBadge={episodeBadge}
          lang={lang}
          sourceUrl={activeSourceUrl}
          sourceType={activeSourceType}
          subtitleUrl={activeSubtitleUrl}
          initialTime={isResumingSameEpisode ? media.lastPositionSeconds : 0}
          isArabicOrigin={isArabicOrigin}
          webSources={webSources}
          availableSubtitles={availableSubtitles}
          subtitleListFailed={subtitleListFailed}
          isSearchingSources={
            isSearchingSources || (sessionStatus === 'active' && needsFreshSourcesAfterReauth)
          }
          sourceErrorKind={sourceErrorKind}
          unairedAirDate={unairedAirDate}
          isReauthenticatingSession={isReauthenticatingSession}
          reauthError={reauthError}
          onReauthenticateSession={onReauthenticateSession}
          isChangingSubLang={isChangingSubLang}
          isResyncingSubtitles={isResyncingSubtitles}
          preferredSubLang={preferredSubLang}
          onChangeSubLang={handleChangeSubtitleLang}
          onResyncSubtitles={handleResyncSubtitles}
          onAutoSwitchSubtitle={(track) => {
            saveChosenSubtitleTrack(watchMediaKey, activeSourceKey, track);
            setResyncedSubUrl(track.vttUrl);
          }}
          onSearchSources={handleManualSearchSources}
          onChangeSource={handleUpdateSource}
          onFailoverSource={(failedUrl) => {
            if (failedUrl) {
              failedSourceUrlsRef.current.add(failedUrl);
            }
            const curIdx = webSources.findIndex((s) => s.url === failedUrl);
            const isEligible = (s: WebSourceLink) =>
              Boolean(s.url) &&
              s.url !== failedUrl &&
              !failedSourceUrlsRef.current.has(s.url) &&
              !userDismissedSourceUrlsRef.current.has(s.url);
            const forwardCandidate =
              curIdx >= 0 ? webSources.slice(curIdx + 1).find(isEligible) : undefined;
            const nextSrc = forwardCandidate || webSources.find(isEligible);
            if (nextSrc) {
              setManualPickedUrl(nextSrc.url);
              return true;
            }
            return false;
          }}
          hasPrevEpisode={Boolean(prevItem)}
          hasNextEpisode={Boolean(nextItem)}
          onPrevEpisode={() =>
            prevItem && handleSelectEpisode(prevItem.season.seasonNumber, prevItem.episode)
          }
          onNextEpisode={() =>
            nextItem && handleSelectEpisode(nextItem.season.seasonNumber, nextItem.episode)
          }
          onProgress={(pos, dur) => {
            const isFinalEp =
              media.mediaType === 'movie' || (!nextItem && !media.hasMoreSeasons);
            onSaveProgress(
              media.id,
              currentSeason?.seasonNumber || 1,
              currentEpisode.number,
              currentEpisode.title,
              pos,
              dur || currentEpisode.durationSeconds || 1440,
              isFinalEp
            );
          }}
        />
      )}

      {/* Compact Quick Episode Switcher for Series / Anime */}
      {media.mediaType !== 'movie' && seasons.length > 0 && browsingSeason && (
        <section
          aria-hidden={sessionStatus === 'expired'}
          inert={sessionStatus === 'expired'}
          className={`space-y-3 rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] p-4 transition-opacity ${
            sessionStatus === 'expired' ? 'pointer-events-none select-none opacity-35' : ''
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[color:var(--nyxo-border)] pb-3">
            <h2 className="text-xs font-bold text-[color:var(--nyxo-text)]">
              {t(lang, 'التنقل السريع', 'Quick Switch')} ({browsingSeason.title})
            </h2>
            {seasons.length > 1 && (
              <div className="flex flex-wrap items-center gap-1.5">
                {seasons.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => setBrowsingSeasonNum(s.seasonNumber)}
                    className={`min-h-[38px] rounded-[8px] px-2.5 py-1 text-[11px] font-semibold transition sm:min-h-[32px] ${
                      s.seasonNumber === browsingSeason.seasonNumber
                        ? 'bg-[color:var(--nyxo-text)] text-[color:var(--nyxo-bg)]'
                        : 'border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-bg)] text-[color:var(--nyxo-text-muted)] hover:text-[color:var(--nyxo-text)]'
                    }`}
                  >
                    {s.title}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 md:grid-cols-6">
            {browsingSeason.episodes.map((ep) => {
              const isSelected =
                browsingSeason.seasonNumber === currentSeason?.seasonNumber &&
                ep.number === currentEpisode?.number;
              return (
                <button
                  key={`${browsingSeason.id}_quick_${ep.number}`}
                  type="button"
                  onClick={() => handleSelectEpisode(browsingSeason.seasonNumber, ep)}
                  className={`nyxo-ease flex min-h-[44px] items-center justify-between gap-2 rounded-[8px] border px-3 py-2 text-start transition duration-150 ${
                    isSelected
                      ? 'border-[color:var(--nyxo-accent)] bg-[color:var(--nyxo-accent)] text-[color:var(--nyxo-accent-fg)]'
                      : 'border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-bg)] text-[color:var(--nyxo-text)] hover:border-[color:var(--nyxo-border-strong)]'
                  }`}
                >
                  <span className="truncate font-mono-tabular text-xs font-bold">
                    {isBrowsingSubMovie ? ep.title : `${t(lang, 'حلقة', 'Ep')} ${ep.number}`}
                  </span>
                  {isSelected ? (
                    <Play className="h-3 w-3 shrink-0 fill-current" />
                  ) : (
                    <span className="font-mono-tabular text-[10px] text-[color:var(--nyxo-text-subtle)]">
                      {formatPlaybackTime(ep.durationSeconds || 1440)}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
