import { useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Check,
  Layers,
  Loader2,
  PenLine,
  Plus,
  RefreshCw,
  Search,
  Upload,
  X,
} from 'lucide-react';
import type { DiscoveredMediaPayload, MediaType } from '../types/media';
import { apiFetch, getDeviceLabel, getOrCreateDeviceId, reportTelemetryEvent } from '../lib/apiClient';
import { extractFirestoreErrorDetails, logSilentActivity } from '../lib/firebase';
import { mediaTypeLabelTranslated, t, toFriendlyErrorMessage, translateSubtitleLanguageLabel, type AppLang } from '../lib/i18n';
import { MediaPoster } from './MediaPoster';

interface AddContentModalProps {
  isOpen: boolean;
  lang: AppLang;
  userId?: string;
  username?: string;
  onClose: () => void;
  onConfirmAdd: (discovered: DiscoveredMediaPayload) => Promise<{ id: string; order: number }>;
  onConfirmManualAdd: (params: {
    title: string;
    year: number;
    mediaType: MediaType;
  }) => Promise<{ id: string; order: number }>;
  onGoToWatchlist: () => void;
  onOpenBulkImport: () => void;
}

type PreferredTypeOption = 'auto' | MediaType;
type AddPathMode = 'search' | 'manual';

interface AddedConfirmation {
  title: string;
  year: number;
  order: number;
}

export function AddContentModal({
  isOpen,
  lang,
  userId,
  username,
  onClose,
  onConfirmAdd,
  onConfirmManualAdd,
  onGoToWatchlist,
  onOpenBulkImport,
}: AddContentModalProps) {
  const [pathMode, setPathMode] = useState<AddPathMode>('search');

  // Search & Add state
  const [query, setQuery] = useState('');
  const [details, setDetails] = useState('');
  const [preferredType, setPreferredType] = useState<PreferredTypeOption>('auto');
  const [excludeIds, setExcludeIds] = useState<string[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState('');
  const [saveError, setSaveError] = useState('');
  const [notFoundMessage, setNotFoundMessage] = useState('');
  const [discovered, setDiscovered] = useState<DiscoveredMediaPayload | null>(null);

  // Manual Add state
  const [manualTitle, setManualTitle] = useState('');
  const [manualYear, setManualYear] = useState(() => String(new Date().getFullYear()));
  const [manualType, setManualType] = useState<MediaType>('movie');
  const [manualError, setManualError] = useState('');

  // Shared post-add confirmation
  const [addedConfirmation, setAddedConfirmation] = useState<AddedConfirmation | null>(null);

  if (!isOpen) return null;

  const resetAllInputs = () => {
    setQuery('');
    setDetails('');
    setPreferredType('auto');
    setExcludeIds([]);
    setDiscovered(null);
    setNotFoundMessage('');
    setError('');
    setSaveError('');
    setManualTitle('');
    setManualYear(String(new Date().getFullYear()));
    setManualType('movie');
    setManualError('');
    setAddedConfirmation(null);
  };

  const handleClose = () => {
    setAddedConfirmation(null);
    onClose();
  };

  const reportSearchMissSilently = (searchText: string, reason: string) => {
    void reportTelemetryEvent({
      eventType: 'search_miss',
      summary: `Search miss for "${searchText.slice(0, 100)}"`,
      detail: reason.slice(0, 300),
    });
    if (userId) {
      void logSilentActivity({
        uid: userId,
        username: username || 'user',
        eventType: 'search_miss',
        summary: `Search miss: "${searchText.slice(0, 120)}"`,
        detail: reason.slice(0, 300),
        deviceId: getOrCreateDeviceId(),
        deviceLabel: getDeviceLabel(),
      });
    }
  };

  const runSearch = async (searchText: string, nextExcludeIds: string[]) => {
    const trimmed = searchText.trim();
    if (!trimmed) {
      setError(
        t(
          lang,
          'اكتب اسم العمل أو الصق الرابط أولاً.',
          'Enter a title or paste a link first.'
        )
      );
      return;
    }
    setError('');
    setSaveError('');
    setNotFoundMessage('');
    setDiscovered(null);
    setAddedConfirmation(null);
    setIsSearching(true);
    try {
      const res = await apiFetch('/api/media/discover', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query: trimmed,
          details: details.trim() || undefined,
          preferredType: preferredType === 'auto' ? undefined : preferredType,
          excludeIds: nextExcludeIds,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 404 || data?.notFound) {
        const msg = toFriendlyErrorMessage(
          data?.error,
          lang,
          'نعتذر، لم يتم العثور على الفيلم أو المسلسل الذي تبحث عنه.',
          'Sorry, we could not find the movie or series you searched for.'
        );
        setNotFoundMessage(msg);
        reportSearchMissSilently(trimmed, typeof data?.error === 'string' && data.error ? data.error : msg);
        return;
      }
      if (!res.ok) {
        throw new Error(data?.error || t(lang, 'تعذر العثور على المحتوى', 'Could not discover content'));
      }
      setDiscovered(data as DiscoveredMediaPayload);
    } catch (err: unknown) {
      const rawMsg = err instanceof Error ? err.message : '';
      const friendly = toFriendlyErrorMessage(
        err,
        lang,
        'حصلت مشكلة في البحث، جرّب تاني.',
        'Search failed, please try again.'
      );
      setError(friendly);
      reportSearchMissSilently(trimmed, rawMsg || friendly);
    } finally {
      setIsSearching(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setExcludeIds([]);
    runSearch(query, []);
  };

  const handleRejectCandidate = () => {
    if (!discovered) return;
    const rejectedTokens = [
      discovered.imdbId,
      discovered.tmdbId,
      discovered.externalId,
      discovered.title,
      discovered.originalTitle,
    ]
      .filter((x): x is string => Boolean(x && x.trim()))
      .map((x) => x.trim());

    const nextExcluded = Array.from(new Set([...excludeIds, ...rejectedTokens]));
    setExcludeIds(nextExcluded);
    runSearch(query, nextExcluded);
  };

  const handleSaveSearch = async (withAllSeasons: boolean) => {
    if (!discovered) return;
    setIsSaving(true);
    setError('');
    setSaveError('');
    try {
      let finalPayload = discovered;
      if (withAllSeasons && discovered.hasMoreSeasons) {
        const existingNums = discovered.seasons.map((s) => s.seasonNumber);
        const res = await apiFetch('/api/media/fetch-all-seasons', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: discovered.title,
            mediaType: discovered.mediaType,
            imdbId: discovered.imdbId,
            tmdbId: discovered.tmdbId || '',
            existingSeasonNumbers: existingNums,
            subtitleLanguage: discovered.subtitleLanguage,
          }),
        });
        const data = await res.json();
        if (res.ok && Array.isArray(data.seasons) && data.seasons.length > 0) {
          const allSeasons = [...discovered.seasons, ...data.seasons].sort(
            (a, b) => a.seasonNumber - b.seasonNumber
          );
          const totalEps = allSeasons.reduce((acc, s) => acc + s.episodes.length, 0);
          finalPayload = {
            ...discovered,
            seasons: allSeasons,
            totalSeasons: allSeasons.length,
            totalEpisodes: Math.max(discovered.totalEpisodes, totalEps),
            hasMoreSeasons: false,
            remainingSeasonsCount: 0,
          };
        }
      }

      const saved = await onConfirmAdd(finalPayload);
      setQuery('');
      setDetails('');
      setPreferredType('auto');
      setExcludeIds([]);
      setDiscovered(null);
      setNotFoundMessage('');
      setSaveError('');
      setAddedConfirmation({
        title: finalPayload.title,
        year: finalPayload.year,
        order: saved.order,
      });
    } catch (err: unknown) {
      const { code } = extractFirestoreErrorDetails(err);
      const baseMsg =
        code === 'permission-denied'
          ? t(
              lang,
              `تعذر الحفظ بسبب الصلاحيات (${code}). تأكد من تفعيل بريدك الإلكتروني ثم حاول مجدداً.`,
              `Could not save due to permissions (${code}). Make sure your email is verified and try again.`
            )
          : `${toFriendlyErrorMessage(
              err,
              lang,
              'حصلت مشكلة في الحفظ، جرّب تاني.',
              'Could not save right now, please try again.'
            )}${code && code !== 'unknown' ? ` (${code})` : ''}`;
      setSaveError(baseMsg);
    } finally {
      setIsSaving(false);
    }
  };

  const handleSaveManual = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSaving) return;
    setManualError('');
    const cleanTitle = manualTitle.trim();
    const parsedYear = Number(manualYear.trim());
    if (!cleanTitle) {
      setManualError(t(lang, 'اكتب اسم العمل أولاً.', 'Enter a title first.'));
      return;
    }
    if (!Number.isInteger(parsedYear) || parsedYear < 1880 || parsedYear > 2100) {
      setManualError(t(lang, 'أدخل سنة إصدار صحيحة بين 1880 و 2100.', 'Enter a valid year between 1880 and 2100.'));
      return;
    }

    setIsSaving(true);
    try {
      const saved = await onConfirmManualAdd({
        title: cleanTitle,
        year: parsedYear,
        mediaType: manualType,
      });
      setManualTitle('');
      setManualError('');
      setAddedConfirmation({
        title: cleanTitle,
        year: parsedYear,
        order: saved.order,
      });
    } catch (err: unknown) {
      const { code } = extractFirestoreErrorDetails(err);
      setManualError(
        `${toFriendlyErrorMessage(
          err,
          lang,
          'تعذر حفظ العمل، حاول مرة أخرى.',
          'Could not save title right now, please try again.'
        )}${code && code !== 'unknown' ? ` (${code})` : ''}`
      );
    } finally {
      setIsSaving(false);
    }
  };

  const canonSeasons = discovered
    ? discovered.seasons.filter((s) => s.seasonNumber < 100)
    : [];
  const relatedMovieSeasons = discovered
    ? discovered.seasons.filter((s) => s.seasonNumber >= 100 && s.seasonNumber < 150)
    : [];
  const specialSeasons = discovered
    ? discovered.seasons.filter((s) => s.seasonNumber >= 150)
    : [];

  const ArrowForward = lang === 'ar' ? ArrowLeft : ArrowRight;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur-md sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="add-content-modal-title"
      onClick={handleClose}
    >
      <div
        className="relative max-h-[calc(100dvh-1.5rem)] w-full max-w-2xl overflow-y-auto rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface)] p-4 shadow-2xl sm:max-h-[90vh] sm:p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-5 flex items-center justify-between gap-4 border-b border-[color:var(--nyxo-border)] pb-4">
          <div className="min-w-0">
            <h2
              id="add-content-modal-title"
              className="text-lg font-extrabold text-[color:var(--nyxo-text)]"
            >
              {t(lang, 'أضف للمكتبة', 'Add to Library')}
            </h2>
            <p className="mt-0.5 text-xs text-[color:var(--nyxo-text-muted)]">
              {t(
                lang,
                'اختر البحث التلقائي أو الإضافة اليدوية، ويتم وضع العمل في نهاية قائمتك بحالة «لم يُشاهد».',
                'Search and fetch details or add manually by title and year; new entries append to your queue as unwatched.'
              )}
            </p>
          </div>
          <button
            type="button"
            onClick={handleClose}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] text-[color:var(--nyxo-text-muted)] transition hover:bg-[color:var(--nyxo-surface-2)] hover:text-[color:var(--nyxo-text)] sm:h-9 sm:w-9"
            aria-label={t(lang, 'إغلاق', 'Close')}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Post-Add Confirmation Screen with Direct Watchlist Link */}
        {addedConfirmation ? (
          <div className="space-y-5 rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-bg)] p-6 text-center">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-[color:var(--nyxo-accent)] text-[color:var(--nyxo-accent-fg)]">
              <Check className="h-6 w-6" />
            </div>
            <div className="space-y-1.5">
              <h3 className="text-lg font-extrabold text-[color:var(--nyxo-text)]">
                {t(lang, 'تمت الإضافة إلى قائمة المشاهدة', 'Added to Your Watchlist')}
              </h3>
              <p className="text-sm text-[color:var(--nyxo-text-muted)]">
                «{addedConfirmation.title}»{' '}
                <span className="font-mono-tabular">({addedConfirmation.year})</span> ·{' '}
                <span className="font-mono-tabular font-bold text-[color:var(--nyxo-text)]">
                  #{addedConfirmation.order}
                </span>{' '}
                · {t(lang, 'لم يُشاهد', 'Unwatched')}
              </p>
            </div>

            <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
              <button
                type="button"
                onClick={() => {
                  resetAllInputs();
                  onClose();
                  onGoToWatchlist();
                }}
                className="nyxo-ease inline-flex min-h-[42px] items-center gap-2 rounded-[var(--nyxo-radius-control)] bg-[color:var(--nyxo-accent)] px-5 py-2 text-xs font-bold text-[color:var(--nyxo-accent-fg)] transition hover:bg-[color:var(--nyxo-accent-hover)]"
              >
                <span>{t(lang, 'الذهاب إلى قائمة المشاهدة', 'Go to Watchlist')}</span>
                <ArrowForward className="h-4 w-4" />
              </button>

              <button
                type="button"
                onClick={() => setAddedConfirmation(null)}
                className="min-h-[42px] rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface)] px-4 py-2 text-xs font-semibold text-[color:var(--nyxo-text)] transition hover:bg-[color:var(--nyxo-surface-2)]"
              >
                {t(lang, 'إضافة عمل آخر', 'Add Another')}
              </button>

              <button
                type="button"
                onClick={handleClose}
                className="min-h-[42px] rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] px-4 py-2 text-xs font-medium text-[color:var(--nyxo-text-muted)] transition hover:text-[color:var(--nyxo-text)]"
              >
                {t(lang, 'إغلاق', 'Close')}
              </button>
            </div>
          </div>
        ) : (
          <>
            {/* Two Clear Paths: Search & Add | Add Manually */}
            <div className="mb-5 grid grid-cols-2 gap-2 rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-bg)] p-1">
              <button
                type="button"
                onClick={() => setPathMode('search')}
                className={`inline-flex min-h-[40px] items-center justify-center gap-2 rounded-[8px] px-3 py-2 text-xs font-bold transition ${
                  pathMode === 'search'
                    ? 'bg-[color:var(--nyxo-accent)] text-[color:var(--nyxo-accent-fg)]'
                    : 'text-[color:var(--nyxo-text-muted)] hover:text-[color:var(--nyxo-text)]'
                }`}
              >
                <Search className="h-3.5 w-3.5" />
                <span>{t(lang, 'بحث وإضافة', 'Search & Add')}</span>
              </button>

              <button
                type="button"
                onClick={() => setPathMode('manual')}
                className={`inline-flex min-h-[40px] items-center justify-center gap-2 rounded-[8px] px-3 py-2 text-xs font-bold transition ${
                  pathMode === 'manual'
                    ? 'bg-[color:var(--nyxo-accent)] text-[color:var(--nyxo-accent-fg)]'
                    : 'text-[color:var(--nyxo-text-muted)] hover:text-[color:var(--nyxo-text)]'
                }`}
              >
                <PenLine className="h-3.5 w-3.5" />
                <span>{t(lang, 'إضافة يدوية', 'Add Manually')}</span>
              </button>
            </div>

            {pathMode === 'manual' ? (
              <form noValidate onSubmit={handleSaveManual} className="space-y-4">
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                  <div className="space-y-1.5 sm:col-span-2">
                    <label
                      htmlFor="manual-title-input"
                      className="block text-xs font-semibold text-[color:var(--nyxo-text)]"
                    >
                      {t(lang, 'اسم العمل', 'Title')}
                    </label>
                    <input
                      id="manual-title-input"
                      type="text"
                      maxLength={200}
                      value={manualTitle}
                      onChange={(e) => {
                        setManualTitle(e.target.value);
                        setManualError('');
                      }}
                      placeholder={t(lang, 'مثال: Inception أو الفيل الأزرق', 'e.g. Inception')}
                      className="min-h-[44px] w-full rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-bg)] px-3.5 py-2 text-sm text-[color:var(--nyxo-text)] placeholder:text-[color:var(--nyxo-text-subtle)] focus:border-[color:var(--nyxo-border-strong)] focus:outline-none"
                      autoFocus
                    />
                  </div>

                  <div className="space-y-1.5">
                    <label
                      htmlFor="manual-year-input"
                      className="block text-xs font-semibold text-[color:var(--nyxo-text)]"
                    >
                      {t(lang, 'سنة الإصدار', 'Year')}
                    </label>
                    <input
                      id="manual-year-input"
                      type="number"
                      inputMode="numeric"
                      value={manualYear}
                      onChange={(e) => {
                        setManualYear(e.target.value);
                        setManualError('');
                      }}
                      className="min-h-[44px] w-full rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-bg)] px-3.5 py-2 font-mono-tabular text-sm text-[color:var(--nyxo-text)] focus:border-[color:var(--nyxo-border-strong)] focus:outline-none"
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-bg)]/70 p-3">
                  <span className="me-1 text-[11px] text-[color:var(--nyxo-text-muted)]">
                    {t(lang, 'النوع:', 'Type:')}
                  </span>
                  {(
                    [
                      { id: 'movie', ar: 'فيلم', en: 'Movie' },
                      { id: 'series', ar: 'مسلسل', en: 'Series' },
                      { id: 'anime', ar: 'أنمي', en: 'Anime' },
                      { id: 'cartoon', ar: 'كرتون', en: 'Cartoon' },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setManualType(opt.id)}
                      className={`min-h-[38px] rounded-[8px] px-3 py-1.5 text-[11px] font-semibold transition sm:min-h-0 ${
                        manualType === opt.id
                          ? 'bg-[color:var(--nyxo-text)] text-[color:var(--nyxo-bg)]'
                          : 'border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] text-[color:var(--nyxo-text-muted)] hover:text-[color:var(--nyxo-text)]'
                      }`}
                    >
                      {t(lang, opt.ar, opt.en)}
                    </button>
                  ))}
                </div>

                {manualError && (
                  <div
                    role="alert"
                    className="flex items-start gap-2 rounded-[var(--nyxo-radius-control)] border border-red-500/35 bg-red-950/35 px-4 py-3 text-xs text-red-200"
                  >
                    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                    <span>{manualError}</span>
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-end gap-2.5 pt-2">
                  <button
                    type="button"
                    onClick={handleClose}
                    className="min-h-[42px] rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] px-4 py-2 text-xs font-medium text-[color:var(--nyxo-text-muted)] hover:border-[color:var(--nyxo-border-strong)] hover:text-[color:var(--nyxo-text)]"
                  >
                    {t(lang, 'إلغاء', 'Cancel')}
                  </button>
                  <button
                    type="submit"
                    disabled={isSaving}
                    className="nyxo-ease inline-flex min-h-[42px] items-center gap-2 rounded-[var(--nyxo-radius-control)] bg-[color:var(--nyxo-accent)] px-5 py-2 text-xs font-bold text-[color:var(--nyxo-accent-fg)] transition hover:bg-[color:var(--nyxo-accent-hover)] disabled:opacity-50"
                  >
                    {isSaving ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" />
                        <span>{t(lang, 'جاري الحفظ...', 'Saving...')}</span>
                      </>
                    ) : (
                      <>
                        <Plus className="h-4 w-4" />
                        <span>{t(lang, 'إضافة في نهاية القائمة', 'Append to Queue')}</span>
                      </>
                    )}
                  </button>
                </div>
              </form>
            ) : (
              <>
                <form noValidate onSubmit={handleSubmit} className="space-y-4">
                  <div className="flex flex-col gap-2.5 sm:flex-row">
                    <div className="relative flex-1">
                      <Search
                        className={`pointer-events-none absolute top-1/2 h-4 w-4 -translate-y-1/2 text-[color:var(--nyxo-text-subtle)] ${
                          lang === 'ar' ? 'right-3.5' : 'left-3.5'
                        }`}
                      />
                      <input
                        type="text"
                        value={query}
                        onChange={(e) => {
                          setQuery(e.target.value);
                          if (error) setError('');
                        }}
                        placeholder={t(
                          lang,
                          'اسم الفيلم، المسلسل، الأنمي، الكرتون أو رابط منشور...',
                          'Movie, series, anime, cartoon name or post link...'
                        )}
                        className={`min-h-[44px] w-full rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-bg)] py-2.5 text-sm text-[color:var(--nyxo-text)] placeholder:text-[color:var(--nyxo-text-subtle)] focus:border-[color:var(--nyxo-border-strong)] focus:outline-none ${
                          lang === 'ar' ? 'pr-10 pl-4' : 'pl-10 pr-4'
                        }`}
                        autoFocus
                      />
                    </div>
                    <button
                      type="submit"
                      disabled={isSearching}
                      className="nyxo-ease inline-flex min-h-[44px] shrink-0 items-center justify-center gap-2 rounded-[var(--nyxo-radius-control)] bg-[color:var(--nyxo-accent)] px-5 py-2.5 text-sm font-bold text-[color:var(--nyxo-accent-fg)] transition duration-200 hover:bg-[color:var(--nyxo-accent-hover)] disabled:opacity-50 whitespace-nowrap"
                    >
                      {isSearching ? (
                        <>
                          <Loader2 className="h-4 w-4 animate-spin" />
                          <span>{t(lang, 'جاري البحث...', 'Searching...')}</span>
                        </>
                      ) : (
                        <>
                          <Search className="h-4 w-4" />
                          <span>{t(lang, 'بحث وجلب', 'Search')}</span>
                        </>
                      )}
                    </button>
                  </div>

                  <div className="space-y-3 rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-bg)]/70 p-3.5">
                    <input
                      type="text"
                      value={details}
                      onChange={(e) => setDetails(e.target.value)}
                      placeholder={t(
                        lang,
                        'تفاصيل إضافية اختيارية: الدولة، السنة، البطل، القصة...',
                        'Optional extra details: country, year, cast, plot...'
                      )}
                      className="min-h-[38px] w-full rounded-[8px] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] px-3 py-2 text-xs text-[color:var(--nyxo-text)] placeholder:text-[color:var(--nyxo-text-subtle)] focus:border-[color:var(--nyxo-border-strong)] focus:outline-none"
                    />
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="me-1 text-[11px] text-[color:var(--nyxo-text-muted)]">
                        {t(lang, 'النوع:', 'Type:')}
                      </span>
                      {(
                        [
                          { id: 'auto', ar: 'تلقائي', en: 'Auto' },
                          { id: 'movie', ar: 'فيلم', en: 'Movie' },
                          { id: 'series', ar: 'مسلسل', en: 'Series' },
                          { id: 'anime', ar: 'أنمي', en: 'Anime' },
                          { id: 'cartoon', ar: 'كرتون', en: 'Cartoon' },
                        ] as const
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setPreferredType(opt.id)}
                          className={`min-h-[38px] rounded-[8px] px-3 py-1.5 text-[11px] font-semibold transition sm:min-h-0 ${
                            preferredType === opt.id
                              ? 'bg-[color:var(--nyxo-text)] text-[color:var(--nyxo-bg)]'
                              : 'border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] text-[color:var(--nyxo-text-muted)] hover:text-[color:var(--nyxo-text)]'
                          }`}
                        >
                          {t(lang, opt.ar, opt.en)}
                        </button>
                      ))}
                    </div>
                  </div>
                </form>

                {error && (
                  <div className="mt-4 rounded-[var(--nyxo-radius-control)] border border-red-500/30 bg-red-950/35 px-4 py-3 text-xs text-red-200">
                    {error}
                  </div>
                )}

                {notFoundMessage && !isSearching && (
                  <div className="mt-6 flex flex-col items-center justify-center gap-3 rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-bg)] px-6 py-10 text-center">
                    <AlertCircle className="h-8 w-8 text-[color:var(--nyxo-accent)]" />
                    <p className="text-sm font-bold text-[color:var(--nyxo-text)]">{notFoundMessage}</p>
                    <p className="max-w-md text-xs text-[color:var(--nyxo-text-muted)]">
                      {t(
                        lang,
                        'يمكنك التبديل إلى «إضافة يدوية» لإضافته بالاسم والسنة مباشرة.',
                        'You can switch to "Add Manually" to add it by title and year directly.'
                      )}
                    </p>
                  </div>
                )}

                {isSearching && (
                  <div className="mt-6 flex flex-col items-center justify-center gap-3 rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-bg)] py-10 text-center">
                    <Loader2 className="h-7 w-7 animate-spin text-[color:var(--nyxo-accent)]" />
                    <p className="text-sm font-medium text-[color:var(--nyxo-text-muted)]">
                      {excludeIds.length > 0
                        ? t(lang, 'جاري البحث عن عمل آخر مطابق لنفس الاسم...', 'Searching for another match...')
                        : t(lang, 'جاري جلب بيانات العمل وترتيب المواسم والحلقات...', 'Fetching details, seasons & episodes...')}
                    </p>
                  </div>
                )}

                {discovered && !isSearching && (
                  <div className="mt-6 space-y-5 rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-bg)]/80 p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[color:var(--nyxo-border)] pb-3">
                      <span className="text-xs font-bold text-[color:var(--nyxo-text)]">
                        {t(lang, 'هل هذا هو العمل المطلوب؟', 'Is this the right title?')}
                      </span>
                      <button
                        type="button"
                        onClick={handleRejectCandidate}
                        disabled={isSaving}
                        className="inline-flex items-center gap-1.5 rounded-[8px] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface)] px-3 py-1.5 text-xs font-medium text-[color:var(--nyxo-text-muted)] transition hover:text-[color:var(--nyxo-text)] disabled:opacity-50"
                      >
                        <RefreshCw className="h-3.5 w-3.5" />
                        <span>{t(lang, 'لا، مش هو — ابحث عن غيره', 'Not this one — find another')}</span>
                      </button>
                    </div>

                    <div className="flex flex-col gap-4 sm:flex-row">
                      <div className="aspect-[2/3] w-32 shrink-0 overflow-hidden rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)]">
                        <MediaPoster
                          src={discovered.posterUrl}
                          alt={discovered.title}
                          mediaType={discovered.mediaType}
                          lang={lang}
                          className="h-full w-full object-cover"
                        />
                      </div>
                      <div className="min-w-0 flex-1 space-y-2">
                        <div>
                          <h3 className="text-lg font-bold text-[color:var(--nyxo-text)]">
                            {discovered.title}
                          </h3>
                          {discovered.originalTitle &&
                            discovered.originalTitle !== discovered.title && (
                              <p className="text-xs text-[color:var(--nyxo-text-muted)]" dir="ltr">
                                {discovered.originalTitle}
                              </p>
                            )}
                          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-[color:var(--nyxo-text-muted)]">
                            <span className="font-semibold text-[color:var(--nyxo-text)]">
                              {mediaTypeLabelTranslated(discovered.mediaType, lang)}
                            </span>
                            {discovered.year > 0 && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="font-mono-tabular">{discovered.year}</span>
                              </>
                            )}
                            {discovered.mediaType !== 'movie' && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="font-mono-tabular">
                                  {discovered.totalEpisodes} {t(lang, 'حلقة', 'eps')}
                                </span>
                              </>
                            )}
                            <span aria-hidden="true">·</span>
                            <span>{translateSubtitleLanguageLabel(discovered.subtitleLanguage, lang)}</span>
                          </div>
                        </div>

                        {discovered.genres.length > 0 && (
                          <p className="text-xs text-[color:var(--nyxo-text-subtle)]">
                            {discovered.genres.join(' · ')}
                          </p>
                        )}

                        {discovered.synopsis && (
                          <p className="line-clamp-3 text-xs leading-relaxed text-[color:var(--nyxo-text-muted)]">
                            {discovered.synopsis}
                          </p>
                        )}

                        <p className="text-[11px] text-[color:var(--nyxo-text-subtle)]">
                          {[
                            canonSeasons.length > 0
                              ? `${t(lang, 'المواسم الأساسية', 'Main seasons')}: ${canonSeasons.length}`
                              : null,
                            relatedMovieSeasons.length > 0
                              ? `${t(lang, 'أفلام مرتبطة', 'Related movies')}: ${relatedMovieSeasons.length}`
                              : null,
                            specialSeasons.length > 0
                              ? `${t(lang, 'حلقات خاصة', 'Specials')}: ${specialSeasons.length}`
                              : null,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </p>
                      </div>
                    </div>

                    {saveError && (
                      <div
                        role="alert"
                        className="flex items-start gap-2 rounded-[var(--nyxo-radius-control)] border border-red-500/40 bg-red-950/40 px-4 py-3 text-xs text-red-200"
                      >
                        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-300" />
                        <span>{saveError}</span>
                      </div>
                    )}

                    {discovered.hasMoreSeasons ? (
                      <div className="space-y-3 border-t border-[color:var(--nyxo-border)] pt-4">
                        <div className="flex items-start gap-3">
                          <Layers className="mt-0.5 h-5 w-5 shrink-0 text-[color:var(--nyxo-accent)]" />
                          <div className="space-y-1">
                            <p className="text-sm font-semibold text-[color:var(--nyxo-text)]">
                              {t(
                                lang,
                                `يوجد ${discovered.remainingSeasonsCount} مواسم إضافية لهذا العمل (إجمالي ${discovered.totalSeasons} مواسم / ${discovered.totalEpisodes} حلقة)`,
                                `${discovered.remainingSeasonsCount} more seasons available (${discovered.totalSeasons} total seasons / ${discovered.totalEpisodes} episodes)`
                              )}
                            </p>
                            <p className="text-xs text-[color:var(--nyxo-text-muted)]">
                              {t(
                                lang,
                                'هل تريد إضافة جميع المواسم داخل هذه البطاقة الواحدة أم الاكتفاء بالموسم المحدد؟',
                                'Add all seasons into this card or only the selected season?'
                              )}
                            </p>
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-2 pt-1">
                          <button
                            type="button"
                            onClick={() => handleSaveSearch(true)}
                            disabled={isSaving}
                            className="inline-flex min-h-[40px] items-center gap-2 rounded-[var(--nyxo-radius-control)] bg-[color:var(--nyxo-accent)] px-4 py-2 text-xs font-bold text-[color:var(--nyxo-accent-fg)] transition hover:bg-[color:var(--nyxo-accent-hover)] disabled:opacity-50"
                          >
                            {isSaving ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Check className="h-3.5 w-3.5" />
                            )}
                            <span>{t(lang, 'نعم، أضف جميع المواسم في بطاقة واحدة', 'Yes, add all seasons')}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => handleSaveSearch(false)}
                            disabled={isSaving}
                            className="inline-flex min-h-[40px] items-center gap-2 rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface)] px-4 py-2 text-xs font-medium text-[color:var(--nyxo-text)] transition hover:bg-[color:var(--nyxo-surface-2)] disabled:opacity-50"
                          >
                            <span>{t(lang, 'الموسم المحدد فقط', 'Selected season only')}</span>
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center justify-end gap-2.5 border-t border-[color:var(--nyxo-border)] pt-4">
                        <button
                          type="button"
                          onClick={handleRejectCandidate}
                          disabled={isSaving}
                          className="min-h-[40px] rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] px-4 py-2 text-xs font-medium text-[color:var(--nyxo-text-muted)] hover:border-[color:var(--nyxo-border-strong)] hover:text-[color:var(--nyxo-text)] disabled:opacity-50"
                        >
                          {t(lang, 'لا، ليس هذا', 'No, try another')}
                        </button>
                        <button
                          type="button"
                          onClick={() => handleSaveSearch(false)}
                          disabled={isSaving}
                          className="inline-flex min-h-[40px] items-center gap-2 rounded-[var(--nyxo-radius-control)] bg-[color:var(--nyxo-accent)] px-5 py-2 text-xs font-bold text-[color:var(--nyxo-accent-fg)] transition hover:bg-[color:var(--nyxo-accent-hover)] disabled:opacity-50"
                        >
                          {isSaving ? (
                            <>
                              <Loader2 className="h-4 w-4 animate-spin" />
                              <span>{t(lang, 'جاري الحفظ...', 'Saving...')}</span>
                            </>
                          ) : (
                            <>
                              <Plus className="h-4 w-4" />
                              <span>{t(lang, 'إضافة لقائمة المشاهدة', 'Add to Watchlist')}</span>
                            </>
                          )}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </>
            )}

            <div className="mt-5 flex flex-wrap items-center justify-between gap-2 border-t border-[color:var(--nyxo-border)] pt-3.5 text-xs text-[color:var(--nyxo-text-muted)]">
              <span>
                {t(lang, 'هل لديك قائمة طويلة من الأعمال؟', 'Have a long list of titles?')}
              </span>
              <button
                type="button"
                onClick={() => {
                  handleClose();
                  onOpenBulkImport();
                }}
                className="inline-flex min-h-[36px] items-center gap-1.5 font-bold text-[color:var(--nyxo-text)] underline hover:opacity-80"
              >
                <Upload className="h-3.5 w-3.5" />
                <span>{t(lang, 'استيراد دفعة واحدة', 'Bulk Import')}</span>
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
