import { useEffect, useMemo, useState } from 'react';
import { Check, Film, Link2, Loader2, Plus, Search, Subtitles, Tv, X } from 'lucide-react';
import { fetchMediaSeasons } from '../lib/firebase';
import { normalizeVideoSource } from '../lib/formatTime';
import { mediaTypeLabelTranslated, t, toFriendlyErrorMessage, type AppLang } from '../lib/i18n';
import type { LibraryMedia, SeasonData, SourceType } from '../types/media';
import { MediaPoster } from './MediaPoster';

interface ImportBridgeModalProps {
  importData: { url: string; title: string } | null;
  lang?: AppLang;
  userId: string;
  library: LibraryMedia[];
  onClose: () => void;
  onAttachToEpisode: (
    mediaId: string,
    seasonId: string,
    seasonNumber: number,
    episodeNumber: number,
    url: string,
    sourceType: SourceType,
    subtitleUrl?: string
  ) => Promise<void>;
  onCreateNewCard: (
    url: string,
    title: string,
    subtitleUrl?: string
  ) => Promise<void>;
}

export function ImportBridgeModal({
  importData,
  lang = 'ar',
  userId,
  library,
  onClose,
  onAttachToEpisode,
  onCreateNewCard,
}: ImportBridgeModalProps) {
  const [filterText, setFilterText] = useState('');
  const [selectedMediaId, setSelectedMediaId] = useState<string>('');
  const [seasons, setSeasons] = useState<SeasonData[]>([]);
  const [loadingSeasons, setLoadingSeasons] = useState(false);
  const [selectedSeasonNum, setSelectedSeasonNum] = useState<number>(1);
  const [selectedEpisodeNum, setSelectedEpisodeNum] = useState<number>(1);
  const [customTitle, setCustomTitle] = useState('');
  const [subtitleUrl, setSubtitleUrl] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!importData) return;
    setCustomTitle(importData.title || t(lang, 'فيديو من المتصفح', 'Video from Browser'));
    setSubtitleUrl('');
    setError('');
    setFilterText('');
    setSelectedMediaId((prev) =>
      prev && library.some((item) => item.id === prev)
        ? prev
        : library[0]?.id || ''
    );
  }, [importData, library, lang]);

  useEffect(() => {
    if (!importData || !userId || !selectedMediaId) {
      setSeasons([]);
      return;
    }
    let cancelled = false;
    setLoadingSeasons(true);
    fetchMediaSeasons(userId, selectedMediaId)
      .then((loaded) => {
        if (cancelled) return;
        setSeasons(loaded);
        const mediaItem = library.find((m) => m.id === selectedMediaId);
        const targetSeason =
          loaded.find((s) => s.seasonNumber === mediaItem?.lastWatchedSeason) ||
          loaded[0];
        if (targetSeason) {
          setSelectedSeasonNum(targetSeason.seasonNumber);
          const targetEp =
            targetSeason.episodes.find(
              (ep) => ep.number === mediaItem?.lastWatchedEpisode
            ) || targetSeason.episodes[0];
          if (targetEp) setSelectedEpisodeNum(targetEp.number);
        }
      })
      .catch(() => {
        if (!cancelled) setSeasons([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingSeasons(false);
      });
    return () => {
      cancelled = true;
    };
  }, [importData, userId, selectedMediaId, library]);

  const filteredLibrary = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    if (!q) return library;
    return library.filter(
      (item) =>
        item.title.toLowerCase().includes(q) ||
        (item.originalTitle || '').toLowerCase().includes(q)
    );
  }, [library, filterText]);

  if (!importData) return null;

  const normalized = normalizeVideoSource(importData.url);
  const sourceBadge =
    normalized.sourceType === 'video'
      ? /\.m3u8(\?|$)/i.test(normalized.url)
        ? t(lang, 'بث HLS (.m3u8)', 'HLS Stream (.m3u8)')
        : t(lang, 'فيديو مباشر (.mp4)', 'Direct Video (.mp4)')
      : t(lang, 'صفحة عرض (Embed)', 'Embed Page');

  const selectedMedia = library.find((m) => m.id === selectedMediaId) || null;
  const currentSeason =
    seasons.find((s) => s.seasonNumber === selectedSeasonNum) || seasons[0];

  const validateOptionalSubtitleUrl = (rawSub: string): boolean => {
    const trimmed = rawSub.trim();
    if (!trimmed) return true;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return true;
      }
    } catch {
      // ignore URL constructor throw
    }
    setError(
      t(
        lang,
        'رابط ملف الترجمة غير صالح. أدخل رابطاً يبدأ بـ http:// أو https://',
        'Invalid subtitle URL. Enter a link starting with http:// or https://'
      )
    );
    return false;
  };

  const handleAttach = async () => {
    if (!selectedMedia || !currentSeason) return;
    if (!validateOptionalSubtitleUrl(subtitleUrl)) return;
    setIsSubmitting(true);
    setError('');
    try {
      await onAttachToEpisode(
        selectedMedia.id,
        currentSeason.id,
        currentSeason.seasonNumber,
        selectedEpisodeNum,
        normalized.url,
        normalized.sourceType,
        subtitleUrl.trim() || undefined
      );
      onClose();
    } catch (err: any) {
      setError(
        toFriendlyErrorMessage(
          err,
          lang,
          'حصلت مشكلة في ربط الفيديو، جرّب تاني.',
          'Could not attach video, please try again.'
        )
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCreateNew = async () => {
    const cleanTitle = customTitle.trim();
    if (!cleanTitle) {
      setError(t(lang, 'اكتب اسم العمل أولاً.', 'Enter a title first.'));
      return;
    }
    if (!validateOptionalSubtitleUrl(subtitleUrl)) return;
    setIsSubmitting(true);
    setError('');
    try {
      await onCreateNewCard(
        normalized.url,
        cleanTitle,
        subtitleUrl.trim() || undefined
      );
      onClose();
    } catch (err: any) {
      setError(
        toFriendlyErrorMessage(
          err,
          lang,
          'حصلت مشكلة في حفظ الفيديو، جرّب تاني.',
          'Could not save video, please try again.'
        )
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur-sm sm:p-4">
      <div className="relative max-h-[calc(100dvh-1.5rem)] w-full max-w-2xl overflow-y-auto rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface)] p-4 shadow-2xl sm:max-h-[90vh] sm:p-6">
        <div className="mb-4 flex items-center justify-between gap-4 border-b border-[color:var(--nyxo-border)] pb-4">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface-2)] text-[color:var(--nyxo-accent)]">
              <Link2 className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <h2 className="text-base font-bold text-[color:var(--nyxo-text)]">
                {t(lang, 'ربط رابط الفيديو الملتقط من إضافة NYXO', 'Attach Captured Video from NYXO Extension')}
              </h2>
              <p className="text-xs text-[color:var(--nyxo-text-muted)]">
                {t(
                  lang,
                  'اختر بطاقة وحلقة من مكتبتك لربط الفيديو بها فوراً، أو أنشئ بطاقة مستقلة',
                  'Pick a library card and episode to attach this video, or create a new card'
                )}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] text-[color:var(--nyxo-text-muted)] transition hover:bg-[color:var(--nyxo-surface-2)] hover:text-[color:var(--nyxo-text)] sm:h-9 sm:w-9"
            aria-label={t(lang, 'إغلاق', 'Close')}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mb-5 space-y-2.5 rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-bg)] p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-[color:var(--nyxo-text)]">
              {t(lang, 'الرابط الملتقط', 'Captured URL')}
            </span>
            <span className="font-mono-tabular text-[11px] font-semibold text-[color:var(--nyxo-accent)]">
              {sourceBadge}
            </span>
          </div>
          <p
            dir="ltr"
            className="truncate rounded-[8px] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] px-2.5 py-1.5 font-mono-tabular text-[11px] text-[color:var(--nyxo-text-muted)]"
          >
            {normalized.url}
          </p>
          <div className="relative">
            <Subtitles
              className={`pointer-events-none absolute top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[color:var(--nyxo-text-subtle)] ${
                lang === 'ar' ? 'right-3' : 'left-3'
              }`}
            />
            <input
              type="text"
              inputMode="url"
              dir="ltr"
              value={subtitleUrl}
              onChange={(e) => {
                setSubtitleUrl(e.target.value);
                if (error) setError('');
              }}
              placeholder={t(lang, '(اختياري) رابط ملف ترجمة .srt أو .vtt', '(Optional) .srt or .vtt subtitle URL')}
              className={`min-h-[42px] w-full rounded-[8px] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] py-2 text-xs text-[color:var(--nyxo-text)] placeholder:text-[color:var(--nyxo-text-subtle)] focus:border-[color:var(--nyxo-border-strong)] focus:outline-none sm:min-h-[36px] ${
                lang === 'ar' ? 'pr-8 pl-3' : 'pl-8 pr-3'
              }`}
            />
          </div>
        </div>

        {error && (
          <div className="mb-4 rounded-[var(--nyxo-radius-control)] border border-red-500/30 bg-red-950/35 px-4 py-2.5 text-xs text-red-200">
            {error}
          </div>
        )}

        {library.length > 0 && (
          <div className="mb-5 space-y-3 rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-bg)] p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-bold text-[color:var(--nyxo-text)]">
                {t(lang, '1. ربط بعمل موجود في مكتبتك', '1. Attach to existing library title')}
              </h3>
              <div className="relative w-full sm:w-52">
                <Search
                  className={`pointer-events-none absolute top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[color:var(--nyxo-text-subtle)] ${
                    lang === 'ar' ? 'right-2.5' : 'left-2.5'
                  }`}
                />
                <input
                  type="text"
                  value={filterText}
                  onChange={(e) => setFilterText(e.target.value)}
                  placeholder={t(lang, 'ابحث داخل مكتبتك...', 'Filter library...')}
                  className={`min-h-[40px] w-full rounded-[8px] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] py-1.5 text-xs text-[color:var(--nyxo-text)] placeholder:text-[color:var(--nyxo-text-subtle)] focus:border-[color:var(--nyxo-border-strong)] focus:outline-none sm:min-h-0 ${
                    lang === 'ar' ? 'pr-8 pl-2.5' : 'pl-8 pr-2.5'
                  }`}
                />
              </div>
            </div>

            <div className="grid max-h-44 grid-cols-1 gap-2 overflow-y-auto sm:grid-cols-2">
              {filteredLibrary.map((item) => {
                const isSelected = item.id === selectedMediaId;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setSelectedMediaId(item.id)}
                    className={`flex items-center justify-between gap-2.5 rounded-[8px] border p-2 text-start transition ${
                      isSelected
                        ? 'border-[color:var(--nyxo-accent)] bg-[color:var(--nyxo-surface-2)]'
                        : 'border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] hover:border-[color:var(--nyxo-border-strong)]'
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <div className="h-11 w-8 shrink-0 overflow-hidden rounded border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface-2)]">
                        <MediaPoster
                          src={item.posterUrl}
                          alt={item.title}
                          mediaType={item.mediaType}
                          lang={lang}
                          className="h-full w-full object-cover"
                        />
                      </div>
                      <div className="min-w-0">
                        <p className="truncate text-xs font-bold text-[color:var(--nyxo-text)]">
                          {item.title}
                        </p>
                        <p className="mt-0.5 flex items-center gap-1 text-[11px] text-[color:var(--nyxo-text-muted)]">
                          {item.mediaType === 'movie' ? (
                            <Film className="h-3 w-3" />
                          ) : (
                            <Tv className="h-3 w-3" />
                          )}
                          <span>
                            {mediaTypeLabelTranslated(item.mediaType, lang)} · {item.year} ·{' '}
                            {item.totalEpisodes} {t(lang, 'حلقة', 'eps')}
                          </span>
                        </p>
                      </div>
                    </div>
                    {isSelected && (
                      <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded bg-[color:var(--nyxo-accent)] text-[color:var(--nyxo-accent-fg)]">
                        <Check className="h-3.5 w-3.5" />
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            {selectedMedia && (
              <div className="space-y-3 border-t border-[color:var(--nyxo-border)] pt-3">
                {loadingSeasons ? (
                  <div className="flex items-center gap-2 text-xs text-[color:var(--nyxo-text-muted)]">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-[color:var(--nyxo-accent)]" />
                    <span>{t(lang, 'جاري تحميل المواسم والحلقات...', 'Loading seasons & episodes...')}</span>
                  </div>
                ) : seasons.length > 0 ? (
                  <>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <div>
                        <label className="mb-1 block text-[11px] text-[color:var(--nyxo-text-muted)]">
                          {t(lang, 'الموسم', 'Season')}
                        </label>
                        <select
                          value={currentSeason?.seasonNumber ?? 1}
                          onChange={(e) => {
                            const sNum = Number(e.target.value);
                            setSelectedSeasonNum(sNum);
                            const found = seasons.find((s) => s.seasonNumber === sNum);
                            if (found?.episodes[0]) {
                              setSelectedEpisodeNum(found.episodes[0].number);
                            }
                          }}
                          className="w-full rounded-[8px] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] px-3 py-2 text-xs text-[color:var(--nyxo-text)] focus:border-[color:var(--nyxo-border-strong)] focus:outline-none"
                        >
                          {seasons.map((s) => (
                            <option key={s.id} value={s.seasonNumber}>
                              {s.title} ({s.episodes.length} {t(lang, 'حلقة', 'eps')})
                            </option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <label className="mb-1 block text-[11px] text-[color:var(--nyxo-text-muted)]">
                          {t(lang, 'الحلقة', 'Episode')}
                        </label>
                        <select
                          value={selectedEpisodeNum}
                          onChange={(e) => setSelectedEpisodeNum(Number(e.target.value))}
                          className="w-full rounded-[8px] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] px-3 py-2 text-xs text-[color:var(--nyxo-text)] focus:border-[color:var(--nyxo-border-strong)] focus:outline-none"
                        >
                          {(currentSeason?.episodes || []).map((ep) => (
                            <option key={ep.number} value={ep.number}>
                              {ep.number} — {ep.title}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={handleAttach}
                      disabled={isSubmitting}
                      className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-[var(--nyxo-radius-control)] bg-[color:var(--nyxo-accent)] px-4 py-2.5 text-xs font-bold text-[color:var(--nyxo-accent-fg)] transition hover:bg-[color:var(--nyxo-accent-hover)] disabled:opacity-50 sm:min-h-[40px]"
                    >
                      {isSubmitting ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Check className="h-4 w-4" />
                      )}
                      <span>
                        {t(
                          lang,
                          `ربط بهذه الحلقة والتشغيل (${selectedMedia.title} · ح${selectedEpisodeNum})`,
                          `Attach & Play (${selectedMedia.title} · Ep ${selectedEpisodeNum})`
                        )}
                      </span>
                    </button>
                  </>
                ) : (
                  <p className="text-xs text-[color:var(--nyxo-text-muted)]">
                    {t(lang, 'لا توجد مواسم محملة لهذا العمل.', 'No seasons loaded for this title.')}
                  </p>
                )}
              </div>
            )}
          </div>
        )}

        <div className="space-y-3 rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-bg)] p-4">
          <h3 className="text-xs font-bold text-[color:var(--nyxo-text)]">
            {library.length > 0
              ? t(lang, '2. أو إضافة كبطاقة مستقلة جديدة في مكتبتك', '2. Or create a new standalone card')
              : t(lang, 'إضافة كبطاقة جديدة في مكتبتك', 'Create a new card in your library')}
          </h3>
          <div className="flex flex-col gap-2 sm:flex-row">
            <input
              type="text"
              value={customTitle}
              onChange={(e) => {
                setCustomTitle(e.target.value);
                if (error) setError('');
              }}
              placeholder={t(lang, 'اسم العمل...', 'Title...')}
              className="min-h-[44px] flex-1 rounded-[8px] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] px-3 py-2 text-xs text-[color:var(--nyxo-text)] placeholder:text-[color:var(--nyxo-text-subtle)] focus:border-[color:var(--nyxo-border-strong)] focus:outline-none sm:min-h-[40px]"
            />
            <button
              type="button"
              onClick={handleCreateNew}
              disabled={isSubmitting}
              className="inline-flex min-h-[44px] shrink-0 items-center justify-center gap-2 rounded-[8px] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface-2)] px-4 py-2 text-xs font-bold text-[color:var(--nyxo-text)] transition hover:bg-[color:var(--nyxo-surface-hover)] disabled:opacity-50 whitespace-nowrap sm:min-h-[40px]"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{t(lang, 'إنشاء بطاقة جديدة', 'Create Card')}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
