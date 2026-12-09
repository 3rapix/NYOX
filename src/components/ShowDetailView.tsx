import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Clapperboard,
  Clock,
  Film,
  Layers,
  Loader2,
  Play,
  RefreshCw,
  Sparkles,
  Star,
  Trash2,
  Tv,
} from 'lucide-react';
import type {
  EpisodeItem,
  LibraryMedia,
  SeasonData,
} from '../types/media';
import { formatMinutesLabel, formatPlaybackTime } from '../lib/formatTime';
import { mediaTypeLabelTranslated, t, translateSubtitleLanguageLabel, type AppLang } from '../lib/i18n';
import { getEffectiveWatchStatus, watchStatusLabel } from '../lib/watchlist';
import { MediaPoster } from './MediaPoster';

interface ShowDetailViewProps {
  media: LibraryMedia;
  seasons: SeasonData[];
  isLoadingSeasons: boolean;
  lang: AppLang;
  onBack: () => void;
  onWatchEpisode: (seasonNumber: number, episodeNumber: number) => void;
  onFetchRemainingSeasons: (media: LibraryMedia, loadedSeasons: SeasonData[]) => Promise<void>;
  onRefreshEpisodes: (media: LibraryMedia, loadedSeasons: SeasonData[]) => Promise<number>;
  onDeleteMedia: (mediaId: string) => Promise<void>;
  onToggleDoneOneTap?: (media: LibraryMedia) => void;
  onEnrichManualMedia?: (media: LibraryMedia) => Promise<boolean>;
}

const sessionSyncedMediaIds = new Set<string>();

export function ShowDetailView({
  media,
  seasons,
  isLoadingSeasons,
  lang,
  onBack,
  onWatchEpisode,
  onFetchRemainingSeasons,
  onRefreshEpisodes,
  onDeleteMedia,
  onToggleDoneOneTap,
  onEnrichManualMedia,
}: ShowDetailViewProps) {
  const canonSeasons = useMemo(
    () =>
      seasons
        .filter((s) => s.seasonNumber < 100)
        .sort((a, b) => a.seasonNumber - b.seasonNumber),
    [seasons]
  );
  const movieSeasons = useMemo(
    () =>
      seasons
        .filter((s) => s.seasonNumber >= 100 && s.seasonNumber < 150)
        .sort((a, b) => a.seasonNumber - b.seasonNumber),
    [seasons]
  );
  const specialSeasons = useMemo(
    () =>
      seasons
        .filter((s) => s.seasonNumber >= 150)
        .sort((a, b) => a.seasonNumber - b.seasonNumber),
    [seasons]
  );

  const [activeSeasonNum, setActiveSeasonNum] = useState<number>(
    media.lastWatchedSeason || canonSeasons[0]?.seasonNumber || seasons[0]?.seasonNumber || 1
  );
  const [isFetchingMore, setIsFetchingMore] = useState(false);
  const [isRefreshingEps, setIsRefreshingEps] = useState(false);
  const [isEnriching, setIsEnriching] = useState(false);
  const [enrichNote, setEnrichNote] = useState('');
  const [refreshNote, setRefreshNote] = useState<string>('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [logoFailed, setLogoFailed] = useState(false);
  const autoCheckedRef = useRef<string>('');
  const effectiveStatus = getEffectiveWatchStatus(media);
  const isCompleted = effectiveStatus === 'completed';

  useEffect(() => {
    setLogoFailed(false);
    setRefreshNote('');
  }, [media.id, media.logoUrl]);

  useEffect(() => {
    if (
      media.mediaType === 'movie' ||
      isLoadingSeasons ||
      seasons.length === 0 ||
      sessionSyncedMediaIds.has(media.id) ||
      autoCheckedRef.current === media.id
    ) {
      return;
    }
    autoCheckedRef.current = media.id;
    sessionSyncedMediaIds.add(media.id);
    onRefreshEpisodes(media, seasons).catch(() => {});
  }, [media, seasons, isLoadingSeasons, onRefreshEpisodes]);

  useEffect(() => {
    if (canonSeasons.length === 0) return;
    const foundSeason =
      canonSeasons.find((s) => s.seasonNumber === activeSeasonNum) || canonSeasons[0];
    if (foundSeason && foundSeason.seasonNumber !== activeSeasonNum) {
      setActiveSeasonNum(foundSeason.seasonNumber);
    }
  }, [canonSeasons, activeSeasonNum]);

  const currentSeason =
    canonSeasons.find((s) => s.seasonNumber === activeSeasonNum) ||
    canonSeasons[0] ||
    seasons[0];
  const firstEpisode: EpisodeItem | undefined = currentSeason?.episodes[0];

  const handleFetchMoreClick = async () => {
    setIsFetchingMore(true);
    try {
      await onFetchRemainingSeasons(media, seasons);
    } finally {
      setIsFetchingMore(false);
    }
  };

  const handleRefreshEpisodesClick = async () => {
    if (isRefreshingEps) return;
    setIsRefreshingEps(true);
    setRefreshNote('');
    try {
      const added = await onRefreshEpisodes(media, seasons);
      setRefreshNote(
        added > 0
          ? t(
              lang,
              `تمت إضافة ${added} حلقة جديدة`,
              added === 1 ? 'Added 1 new episode' : `Added ${added} new episodes`
            )
          : t(lang, 'الحلقات محدثة', 'Episodes up to date')
      );
    } catch {
      setRefreshNote(t(lang, 'تعذر التحديث الآن', 'Refresh failed'));
    } finally {
      setIsRefreshingEps(false);
    }
  };

  const heroBackdrop = media.backdropUrl || media.posterUrl || '';
  const hasResume = media.lastPositionSeconds > 10;
  const resumeSeason = media.lastWatchedSeason || currentSeason?.seasonNumber || 1;
  const resumeEpisode = media.lastWatchedEpisode || firstEpisode?.number || 1;
  const todayIso = new Date().toISOString().slice(0, 10);

  return (
    <div className="space-y-8">
      {/* Top Action Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 sm:gap-4">
        <button
          type="button"
          onClick={onBack}
          className="nyxo-ease inline-flex min-h-[44px] items-center gap-2 rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] px-4 py-2 text-xs font-semibold text-[color:var(--nyxo-text)] transition duration-200 hover:border-[color:var(--nyxo-border-strong)] hover:bg-[color:var(--nyxo-surface-2)] sm:min-h-[40px]"
        >
          {lang === 'ar' ? <ArrowRight className="h-4 w-4" /> : <ArrowLeft className="h-4 w-4" />}
          <span>{t(lang, 'العودة للمكتبة', 'Back to Library')}</span>
        </button>

        <div className="flex flex-wrap items-center gap-2">
          {onToggleDoneOneTap && (
            <button
              type="button"
              onClick={() => onToggleDoneOneTap(media)}
              aria-pressed={isCompleted}
              className={`nyxo-ease inline-flex min-h-[44px] items-center gap-1.5 rounded-[var(--nyxo-radius-control)] px-4 py-2 text-xs font-bold transition sm:min-h-[40px] ${
                isCompleted
                  ? 'bg-[color:var(--nyxo-accent)] text-[color:var(--nyxo-accent-fg)]'
                  : 'border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface)] text-[color:var(--nyxo-text)] hover:bg-[color:var(--nyxo-surface-2)]'
              }`}
            >
              <Check className="h-3.5 w-3.5" />
              <span>{t(lang, 'خلصت', 'Done')}</span>
            </button>
          )}
          {media.mediaType !== 'movie' && seasons.length > 0 && (
            <button
              type="button"
              onClick={handleRefreshEpisodesClick}
              disabled={isRefreshingEps || isLoadingSeasons}
              className="nyxo-ease inline-flex min-h-[44px] items-center gap-1.5 rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] px-3.5 py-2 text-xs text-[color:var(--nyxo-text-muted)] transition duration-200 hover:border-[color:var(--nyxo-border-strong)] hover:text-[color:var(--nyxo-text)] disabled:opacity-50 sm:min-h-[40px]"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${isRefreshingEps ? 'animate-spin' : ''}`} />
              <span>{refreshNote || t(lang, 'تحديث الحلقات', 'Refresh Episodes')}</span>
            </button>
          )}
          {!confirmDelete ? (
            <button
              type="button"
              onClick={() => setConfirmDelete(true)}
              className="nyxo-ease inline-flex min-h-[44px] items-center gap-1.5 rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] px-4 py-2 text-xs text-[color:var(--nyxo-text-muted)] transition duration-200 hover:border-red-500/40 hover:text-red-300 sm:min-h-[40px]"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>{t(lang, 'حذف من المكتبة', 'Remove')}</span>
            </button>
          ) : (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => onDeleteMedia(media.id)}
                className="min-h-[44px] rounded-[var(--nyxo-radius-control)] bg-red-500 px-4 py-2 text-xs font-bold text-white transition hover:bg-red-400 sm:min-h-[40px]"
              >
                {t(lang, 'تأكيد الحذف', 'Confirm Remove')}
              </button>
              <button
                type="button"
                onClick={() => setConfirmDelete(false)}
                className="min-h-[44px] rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] px-4 py-2 text-xs text-[color:var(--nyxo-text-muted)] transition hover:bg-[color:var(--nyxo-surface-2)] sm:min-h-[40px]"
              >
                {t(lang, 'إلغاء', 'Cancel')}
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Atmospheric Detail Hero */}
      <section className="relative overflow-hidden rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] shadow-[0_24px_64px_rgba(0,0,0,0.55)]">
        {heroBackdrop && (
          <div className="pointer-events-none absolute inset-0">
            <img
              src={heroBackdrop}
              alt=""
              referrerPolicy="no-referrer"
              className="h-full w-full object-cover object-center opacity-35"
            />
            <div
              className={
                lang === 'ar'
                  ? 'absolute inset-0 bg-gradient-to-l from-[color:var(--nyxo-bg)] via-[color:var(--nyxo-bg)]/85 to-[color:var(--nyxo-bg)]/35'
                  : 'absolute inset-0 bg-gradient-to-r from-[color:var(--nyxo-bg)] via-[color:var(--nyxo-bg)]/85 to-[color:var(--nyxo-bg)]/35'
              }
            />
            <div className="absolute inset-0 bg-gradient-to-t from-[color:var(--nyxo-bg)] via-transparent to-[color:var(--nyxo-bg)]/50" />
          </div>
        )}

        <div className="relative z-10 grid grid-cols-1 items-center gap-6 p-5 sm:gap-8 sm:p-6 lg:grid-cols-12 lg:p-10">
          <div className="flex flex-col justify-between gap-6 lg:col-span-9">
            <div className="space-y-3.5">
              {media.logoUrl && !logoFailed ? (
                <div className="space-y-2.5">
                  <img
                    src={media.logoUrl}
                    alt={media.title}
                    referrerPolicy="no-referrer"
                    onError={() => setLogoFailed(true)}
                    className="max-h-20 w-auto max-w-xs object-contain drop-shadow-[0_4px_20px_rgba(0,0,0,0.95)]"
                  />
                  <h1 className="text-sm font-bold text-[color:var(--nyxo-text-muted)]">{media.title}</h1>
                </div>
              ) : (
                <h1 className="text-3xl font-black tracking-tight text-[color:var(--nyxo-text)] sm:text-4xl text-balance">
                  {media.title}
                </h1>
              )}

              {/* Zero-Pill Clean Metadata Line */}
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-[color:var(--nyxo-text-muted)]">
                {media.rating && (
                  <>
                    <span className="inline-flex items-center gap-1 font-mono-tabular font-bold text-[color:var(--nyxo-text)]">
                      <Star className="h-3.5 w-3.5 fill-[color:var(--nyxo-accent)] text-[color:var(--nyxo-accent)]" />
                      <span>{media.rating}</span>
                    </span>
                    <span aria-hidden="true">·</span>
                  </>
                )}
                <span className="font-semibold text-[color:var(--nyxo-text)]">
                  {mediaTypeLabelTranslated(media.mediaType, lang)}
                </span>
                {media.year > 0 && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono-tabular">{media.year}</span>
                  </>
                )}
                {canonSeasons.length > 0 && media.mediaType !== 'movie' && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono-tabular">
                      {canonSeasons.length} {t(lang, 'مواسم', 'seasons')}
                    </span>
                  </>
                )}
                {movieSeasons.length > 0 && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono-tabular">
                      {movieSeasons.length} {t(lang, 'أفلام', 'movies')}
                    </span>
                  </>
                )}
                {media.mediaType !== 'movie' && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono-tabular">
                      {media.totalEpisodes} {t(lang, 'حلقة', 'eps')}
                    </span>
                  </>
                )}
                <span aria-hidden="true">·</span>
                <span>{translateSubtitleLanguageLabel(media.subtitleLanguage, lang)}</span>
                {typeof media.order === 'number' && media.order > 0 && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono-tabular">#{media.order}</span>
                  </>
                )}
                <span aria-hidden="true">·</span>
                <span className="font-semibold text-[color:var(--nyxo-text)]">
                  {watchStatusLabel(effectiveStatus, lang)}
                </span>
              </div>

              {media.synopsis && (
                <p className="max-w-3xl text-sm leading-relaxed text-[color:var(--nyxo-text-muted)]">
                  {media.synopsis}
                </p>
              )}

              {media.genres && media.genres.length > 0 && (
                <p className="text-xs text-[color:var(--nyxo-text-subtle)]">
                  {media.genres.join(' · ')}
                </p>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-4 pt-1">
              <button
                type="button"
                onClick={() => onWatchEpisode(resumeSeason, resumeEpisode)}
                className="nyxo-ease inline-flex min-h-[44px] items-center gap-2 rounded-[var(--nyxo-radius-control)] bg-[color:var(--nyxo-accent)] px-6 py-3 text-xs font-bold text-[color:var(--nyxo-accent-fg)] shadow-lg transition duration-200 hover:bg-[color:var(--nyxo-accent-hover)]"
              >
                <Play className="h-4 w-4 fill-current" />
                <span>
                  {hasResume
                    ? media.mediaType === 'movie'
                      ? `${t(lang, 'متابعة المشاهدة', 'Continue')} · ${
                          lang === 'en'
                            ? formatPlaybackTime(media.lastPositionSeconds)
                            : formatMinutesLabel(media.lastPositionSeconds, lang)
                        }`
                      : `${t(lang, 'متابعة', 'Resume')} · ${t(lang, 'الحلقة', 'Ep')} ${resumeEpisode}`
                    : media.mediaType === 'movie'
                    ? t(lang, 'مشاهدة الفيلم الآن', 'Watch Movie Now')
                    : `${t(lang, 'بدء المشاهدة', 'Start Watching')} · ${t(lang, 'الحلقة', 'Ep')} ${
                        firstEpisode?.number || 1
                      }`}
                </span>
              </button>

              {hasResume && media.mediaType !== 'movie' && (
                <span className="inline-flex items-center gap-1.5 text-xs text-[color:var(--nyxo-text-muted)]">
                  <Clock className="h-3.5 w-3.5 text-[color:var(--nyxo-accent)]" />
                  <span>
                    {t(lang, 'توقفت عند', 'Stopped at')}{' '}
                    {lang === 'en'
                      ? formatPlaybackTime(media.lastPositionSeconds)
                      : formatMinutesLabel(media.lastPositionSeconds, lang)}
                  </span>
                </span>
              )}
            </div>
          </div>

          <div className="lg:col-span-3">
            <div className="mx-auto w-full max-w-[200px] overflow-hidden rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface-2)] shadow-2xl sm:max-w-[220px] lg:ms-auto lg:me-0">
              <div className="relative aspect-[2/3] w-full">
                <MediaPoster
                  src={media.posterUrl}
                  alt={media.title}
                  mediaType={media.mediaType}
                  lang={lang}
                  className="h-full w-full object-cover"
                />
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Hydrate metadata & episodes for manually added / bulk-imported items */}
      {!isLoadingSeasons && seasons.length === 0 && onEnrichManualMedia && (
        <div className="flex flex-wrap items-center justify-between gap-4 rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface)] px-5 py-4">
          <div className="flex items-start gap-3">
            <Sparkles className="mt-0.5 h-5 w-5 shrink-0 text-[color:var(--nyxo-accent)]" />
            <div className="space-y-0.5">
              <p className="text-sm font-bold text-[color:var(--nyxo-text)]">
                {t(lang, 'عمل مضاف يدوياً — بدون بوستر أو حلقات محفوظة بعد', 'Manually added entry — metadata & episodes not loaded yet')}
              </p>
              <p className="text-xs text-[color:var(--nyxo-text-muted)]">
                {enrichNote ||
                  t(
                    lang,
                    'يمكنك تشغيل المشاهدة مباشرة أو جلب البوستر والتفاصيل تلقائياً.',
                    'You can start playback directly or fetch poster & episode metadata automatically.'
                  )}
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={isEnriching}
            onClick={async () => {
              setIsEnriching(true);
              setEnrichNote('');
              try {
                const ok = await onEnrichManualMedia(media);
                if (!ok) {
                  setEnrichNote(t(lang, 'لم نعثر على تطابق تلقائي، يمكنك المشاهدة مباشرة.', 'No automatic match found; you can still play directly.'));
                }
              } finally {
                setIsEnriching(false);
              }
            }}
            className="nyxo-ease inline-flex min-h-[40px] items-center gap-2 rounded-[var(--nyxo-radius-control)] bg-[color:var(--nyxo-accent)] px-4 py-2 text-xs font-bold text-[color:var(--nyxo-accent-fg)] transition hover:bg-[color:var(--nyxo-accent-hover)] disabled:opacity-60 whitespace-nowrap"
          >
            {isEnriching ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>{t(lang, 'جاري الجلب...', 'Fetching...')}</span>
              </>
            ) : (
              <span>{t(lang, 'جلب البوستر والتفاصيل تلقائياً', 'Fetch Metadata Automatically')}</span>
            )}
          </button>
        </div>
      )}

      {/* Remaining Seasons Prompt */}
      {media.hasMoreSeasons && (
        <div className="flex flex-wrap items-center justify-between gap-4 rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] px-5 py-4">
          <div className="flex items-start gap-3">
            <Layers className="mt-0.5 h-5 w-5 shrink-0 text-[color:var(--nyxo-accent)]" />
            <div className="space-y-0.5">
              <p className="text-sm font-bold text-[color:var(--nyxo-text)]">
                {t(
                  lang,
                  `تتوفر مواسم أخرى لهذا العمل (${media.totalSeasons} مواسم إجمالاً)`,
                  `More seasons available (${media.totalSeasons} total seasons)`
                )}
              </p>
              <p className="text-xs text-[color:var(--nyxo-text-muted)]">
                {t(
                  lang,
                  'يمكنك جلب وترتيب جميع المواسم الباقية داخل هذه الصفحة بضغطة واحدة.',
                  'Load and organize all remaining seasons inside this page with one click.'
                )}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleFetchMoreClick}
            disabled={isFetchingMore}
            className="nyxo-ease inline-flex min-h-[40px] items-center gap-2 rounded-[var(--nyxo-radius-control)] bg-[color:var(--nyxo-text)] px-4 py-2 text-xs font-bold text-[color:var(--nyxo-bg)] transition duration-200 hover:opacity-90 disabled:opacity-60 whitespace-nowrap"
          >
            {isFetchingMore ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>{t(lang, 'جاري جلب المواسم...', 'Loading seasons...')}</span>
              </>
            ) : (
              <span>{t(lang, 'إضافة جميع المواسم الباقية', 'Load Remaining Seasons')}</span>
            )}
          </button>
        </div>
      )}

      {/* Section 1: Main Story & Episodes */}
      {(media.mediaType !== 'movie' || canonSeasons.length > 1) && (
        <section className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[color:var(--nyxo-border)] pb-3.5">
            <div className="flex items-center gap-2">
              <Tv className="h-4 w-4 text-[color:var(--nyxo-accent)]" />
              <h2 className="text-base font-bold text-[color:var(--nyxo-text)]">
                {t(lang, 'الحلقات والمواسم', 'Seasons & Episodes')}
              </h2>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {canonSeasons.map((season) => {
                const isActive = season.seasonNumber === currentSeason?.seasonNumber;
                return (
                  <button
                    key={season.id}
                    type="button"
                    onClick={() => setActiveSeasonNum(season.seasonNumber)}
                    className={`nyxo-ease min-h-[42px] rounded-[8px] px-3.5 py-1.5 text-xs font-semibold transition duration-150 whitespace-nowrap sm:min-h-[36px] ${
                      isActive
                        ? 'bg-[color:var(--nyxo-text)] text-[color:var(--nyxo-bg)]'
                        : 'border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] text-[color:var(--nyxo-text-muted)] hover:border-[color:var(--nyxo-border-strong)] hover:text-[color:var(--nyxo-text)]'
                    }`}
                  >
                    {season.title}{' '}
                    <span
                      className={`font-mono-tabular text-[11px] ${
                        isActive ? 'text-zinc-600' : 'text-[color:var(--nyxo-text-subtle)]'
                      }`}
                    >
                      ({season.episodes.length})
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {isLoadingSeasons ? (
            <div className="flex items-center justify-center py-12 text-xs text-[color:var(--nyxo-text-muted)]">
              <Loader2 className="me-2 h-4 w-4 animate-spin text-[color:var(--nyxo-accent)]" />
              <span>{t(lang, 'جاري تحميل قائمة الحلقات...', 'Loading episode list...')}</span>
            </div>
          ) : currentSeason ? (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              {currentSeason.episodes.map((ep) => {
                const isSavedPoint =
                  media.lastWatchedSeason === currentSeason.seasonNumber &&
                  media.lastWatchedEpisode === ep.number &&
                  media.lastPositionSeconds > 5;
                const isFutureEp = Boolean(
                  ep.airDate && /^\d{4}-\d{2}-\d{2}$/.test(ep.airDate) && ep.airDate > todayIso
                );

                return (
                  <button
                    key={`${currentSeason.id}_ep_${ep.number}`}
                    type="button"
                    onClick={() => onWatchEpisode(currentSeason.seasonNumber, ep.number)}
                    className={`nyxo-ease group flex min-h-[64px] items-center justify-between gap-3 rounded-[var(--nyxo-radius-card)] p-3 text-start transition duration-200 ${
                      isSavedPoint
                        ? 'bg-[color:var(--nyxo-surface-2)] ring-1 ring-white/40'
                        : isFutureEp
                        ? 'bg-[color:var(--nyxo-surface)]/45 opacity-70 hover:bg-[color:var(--nyxo-surface)] hover:opacity-100'
                        : 'bg-[color:var(--nyxo-surface)]/75 hover:bg-[color:var(--nyxo-surface-2)]'
                    }`}
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-3">
                      {ep.thumbnail ? (
                        <div className="relative aspect-video w-20 shrink-0 overflow-hidden rounded-[10px] bg-[color:var(--nyxo-surface-2)] ring-1 ring-white/10 sm:w-28">
                          <img
                            src={ep.thumbnail}
                            alt={ep.title}
                            referrerPolicy="no-referrer"
                            className="h-full w-full object-cover opacity-85 transition duration-200 group-hover:scale-[1.03] group-hover:opacity-100"
                          />
                          <div className="absolute inset-0 flex items-center justify-center bg-black/30">
                            <span className="rounded-md bg-black/80 px-2 py-0.5 font-mono-tabular text-[11px] font-bold text-white">
                              {ep.number}
                            </span>
                          </div>
                        </div>
                      ) : (
                        <div className="nyxo-ease flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-[color:var(--nyxo-surface-2)] font-mono-tabular text-sm font-bold text-[color:var(--nyxo-text-muted)] transition duration-200 group-hover:bg-[color:var(--nyxo-accent)] group-hover:text-[color:var(--nyxo-accent-fg)] sm:h-12 sm:w-12">
                          {ep.number}
                        </div>
                      )}
                      <div className="min-w-0 space-y-1">
                        <p className="line-clamp-2 break-words text-sm font-semibold leading-snug text-[color:var(--nyxo-text)]">
                          {ep.title}
                        </p>
                        <p className="text-xs text-[color:var(--nyxo-text-muted)]">
                          {isSavedPoint
                            ? `${t(lang, 'متوقف عند', 'Stopped at')} ${formatPlaybackTime(media.lastPositionSeconds)}`
                            : isFutureEp
                            ? `${t(lang, 'تُعرض قريباً', 'Airing soon')} · ${ep.airDate}`
                            : translateSubtitleLanguageLabel(currentSeason.subtitleStatus, lang)}
                        </p>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2 ps-1 sm:gap-2.5">
                      <span className="font-mono-tabular text-xs text-[color:var(--nyxo-text-subtle)]">
                        {formatPlaybackTime(ep.durationSeconds || 1440)}
                      </span>
                      <span className="flex h-8 w-8 items-center justify-center rounded-full bg-white/5 text-[color:var(--nyxo-text-muted)] transition group-hover:bg-white group-hover:text-black">
                        <Play className="h-3.5 w-3.5 fill-current" />
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          ) : null}
        </section>
      )}

      {/* Section 2: Related Movies Sub-Cards */}
      {movieSeasons.length > 0 && (
        <section className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[color:var(--nyxo-border)] pb-3">
            <div className="flex items-center gap-2">
              <Film className="h-4 w-4 text-[color:var(--nyxo-accent)]" />
              <h2 className="text-base font-bold text-[color:var(--nyxo-text)]">
                {t(lang, 'الأفلام المرتبطة', 'Related Movies')} ({movieSeasons.length})
              </h2>
            </div>
            <span className="text-xs text-[color:var(--nyxo-text-muted)]">
              {t(lang, 'مرتبة حسب سنة الإصدار', 'Sorted by release year')}
            </span>
          </div>

          <div className="grid grid-cols-2 gap-x-5 gap-y-7 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
            {movieSeasons.map((mv) => {
              const ep = mv.episodes[0];
              const thumb = ep?.thumbnail || media.posterUrl || '';
              return (
                <button
                  key={mv.id}
                  type="button"
                  onClick={() => onWatchEpisode(mv.seasonNumber, 1)}
                  className="group flex flex-col text-start"
                >
                  <div className="nyxo-ease relative aspect-[2/3] w-full overflow-hidden rounded-[var(--nyxo-radius-card)] bg-[color:var(--nyxo-surface)] ring-1 ring-white/10 shadow-lg transition duration-200 group-hover:-translate-y-1 group-hover:ring-white/40">
                    <MediaPoster
                      src={thumb}
                      alt={mv.title}
                      mediaType="movie"
                      lang={lang}
                      className="nyxo-ease h-full w-full object-cover transition duration-300 group-hover:scale-[1.04]"
                    />
                    <div className="pointer-events-none absolute inset-0 flex items-center justify-center opacity-0 transition duration-200 group-hover:opacity-100">
                      <span className="flex h-10 w-10 items-center justify-center rounded-full bg-white/95 text-black shadow-xl">
                        <Play className="h-4 w-4 fill-current" />
                      </span>
                    </div>
                  </div>
                  <div className="space-y-1 pt-2.5">
                    <p className="line-clamp-2 text-xs font-bold text-[color:var(--nyxo-text)]">
                      {mv.title}
                    </p>
                    <p className="text-[11px] text-[color:var(--nyxo-text-muted)]">
                      <span className="font-mono-tabular">{mv.year}</span> ·{' '}
                      {t(lang, 'مشاهدة الفيلم', 'Watch Movie')}
                    </p>
                  </div>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {/* Section 3: Specials / OVAs Sub-Cards */}
      {specialSeasons.length > 0 && (
        <section className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[color:var(--nyxo-border)] pb-3">
            <div className="flex items-center gap-2">
              <Clapperboard className="h-4 w-4 text-[color:var(--nyxo-accent)]" />
              <h2 className="text-base font-bold text-[color:var(--nyxo-text)]">
                {t(lang, 'حلقات إضافية و OVA', 'Specials & OVAs')} ({specialSeasons.length})
              </h2>
            </div>
            <span className="text-xs text-[color:var(--nyxo-text-muted)]">
              {t(lang, 'محتوى جانبي وإضافي', 'Side stories & specials')}
            </span>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {specialSeasons.map((sp) => {
              const firstSpEp = sp.episodes[0];
              const thumb = firstSpEp?.thumbnail || '';
              return (
                <button
                  key={sp.id}
                  type="button"
                  onClick={() => onWatchEpisode(sp.seasonNumber, firstSpEp?.number || 1)}
                  className="nyxo-ease group flex items-center justify-between gap-3 rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] p-3.5 text-start transition duration-200 hover:border-[color:var(--nyxo-border-strong)] hover:bg-[color:var(--nyxo-surface-2)]"
                >
                  <div className="flex min-w-0 items-center gap-3">
                    {thumb ? (
                      <div className="relative h-14 w-11 shrink-0 overflow-hidden rounded-[8px] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface-2)]">
                        <img
                          src={thumb}
                          alt={sp.title}
                          referrerPolicy="no-referrer"
                          className="h-full w-full object-cover"
                        />
                      </div>
                    ) : (
                      <div className="nyxo-ease flex h-12 w-12 shrink-0 items-center justify-center rounded-[8px] bg-[color:var(--nyxo-surface-2)] text-[color:var(--nyxo-text-muted)] transition duration-200 group-hover:bg-[color:var(--nyxo-accent)] group-hover:text-[color:var(--nyxo-accent-fg)]">
                        <Clapperboard className="h-4 w-4" />
                      </div>
                    )}
                    <div className="min-w-0">
                      <p className="line-clamp-2 break-words text-xs font-bold leading-snug text-[color:var(--nyxo-text)]">
                        {sp.title}
                      </p>
                      <p className="mt-0.5 text-[11px] text-[color:var(--nyxo-text-muted)]">
                        {sp.year} · {sp.episodes.length} {t(lang, 'حلقة · محتوى إضافي', 'eps · Special')}
                      </p>
                    </div>
                  </div>
                  <Play className="h-3.5 w-3.5 shrink-0 text-[color:var(--nyxo-text-subtle)] transition group-hover:fill-[color:var(--nyxo-accent)] group-hover:text-[color:var(--nyxo-accent)]" />
                </button>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
